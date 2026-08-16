/**
 * Working out what depends on what, so formulas are evaluated in an order where
 * every input already has its value.
 *
 * A formula can read another formula. `total = qty * price` and
 * `total_with_tax = total * 1.2` has to evaluate `total` first, and a cycle has
 * to be caught when the field is defined rather than when a row is saved.
 */

import type { FieldDef } from '../metadata/types.ts';
import { FormulaError, type FormulaValue, type Node } from './ast.ts';
import { parse, referencedFields } from './parser.ts';
import { castResult, evaluate } from './evaluate.ts';

export interface CompiledFormula {
  readonly field: FieldDef;
  readonly ast: Node;
  readonly dependsOn: readonly string[];
}

export function expressionOf(field: FieldDef): string {
  const expression = field.options.expression;
  if (expression === undefined || expression.trim() === '') {
    throw new FormulaError(`Formula field "${field.label}" has no expression`);
  }
  return expression;
}

/**
 * Parse every formula field and order them so dependencies come first.
 *
 * Throws on an unknown reference or a cycle. Both are schema-definition
 * problems, and this runs whenever a field is created or edited, so they are
 * caught before any row can hit them.
 */
export function compile(fields: readonly FieldDef[]): CompiledFormula[] {
  const byName = new Map(fields.map((f) => [f.physicalName, f]));
  const formulas = fields.filter((f) => f.type === 'formula');

  const compiled = formulas.map((field): CompiledFormula => {
    const ast = parse(expressionOf(field));
    const dependsOn = referencedFields(ast);

    for (const name of dependsOn) {
      if (!byName.has(name)) {
        throw new FormulaError(
          `"${field.label}" refers to "${name}", which is not a field on this table`,
        );
      }
      if (name === field.physicalName) {
        throw new FormulaError(`"${field.label}" refers to itself`);
      }
    }

    return { field, ast, dependsOn };
  });

  return topologicalSort(compiled);
}

/**
 * Depth-first topological sort. `visiting` catches a cycle in the act, which is
 * the only way to name the fields involved — a plain "cycle detected" tells the
 * user nothing about which two formulas to look at.
 */
function topologicalSort(formulas: readonly CompiledFormula[]): CompiledFormula[] {
  const byName = new Map(formulas.map((f) => [f.field.physicalName, f]));
  const ordered: CompiledFormula[] = [];
  const done = new Set<string>();
  const visiting = new Set<string>();

  const visit = (formula: CompiledFormula, trail: string[]): void => {
    const name = formula.field.physicalName;
    if (done.has(name)) return;

    if (visiting.has(name)) {
      const cycle = [...trail.slice(trail.indexOf(name)), name];
      throw new FormulaError(`These formulas depend on each other: ${cycle.join(' → ')}`);
    }

    visiting.add(name);
    for (const dependency of formula.dependsOn) {
      // Only formula dependencies constrain the order; a plain column is
      // already there when the row arrives.
      const next = byName.get(dependency);
      if (next !== undefined) visit(next, [...trail, name]);
    }
    visiting.delete(name);

    done.add(name);
    ordered.push(formula);
  };

  for (const formula of formulas) visit(formula, []);
  return ordered;
}

/**
 * Compute every formula for one row.
 *
 * `values` is the row as it will be after the write — existing values merged
 * with whatever the caller supplied. Results are folded back in as they are
 * produced, so a formula reading another formula sees the new value rather than
 * the stale one.
 */
export function computeFormulas(
  fields: readonly FieldDef[],
  values: ReadonlyMap<string, FormulaValue>,
): Map<string, unknown> {
  const order = compile(fields);
  if (order.length === 0) return new Map();

  const context = new Map<string, FormulaValue>(values);
  for (const field of fields) {
    if (!context.has(field.physicalName)) context.set(field.physicalName, null);
  }

  const results = new Map<string, unknown>();
  for (const formula of order) {
    let value: FormulaValue;
    try {
      value = evaluate(formula.ast, { fields: context });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new FormulaError(`"${formula.field.label}" could not be calculated: ${detail}`);
    }

    context.set(formula.field.physicalName, value);
    results.set(
      formula.field.physicalName,
      castResult(value, formula.field.options.resultType ?? 'text'),
    );
  }

  return results;
}

/**
 * Check an expression without saving it. Used when a formula field is created
 * or edited, and by the designer's live validation.
 */
export function validateExpression(
  expression: string,
  siblings: readonly FieldDef[],
  self?: FieldDef,
): { dependsOn: string[] } {
  const ast = parse(expression);
  const dependsOn = referencedFields(ast);
  const byName = new Map(siblings.map((f) => [f.physicalName, f]));

  for (const name of dependsOn) {
    if (!byName.has(name)) {
      throw new FormulaError(`There is no field called "${name}"`);
    }
    if (self !== undefined && name === self.physicalName) {
      throw new FormulaError(`"${self.label}" refers to itself`);
    }
  }

  // Compiling the whole set is what catches a cycle introduced through another
  // formula, which checking this expression alone never could.
  if (self !== undefined) {
    compile([...siblings.filter((f) => f.id !== self.id), { ...self, options: { ...self.options, expression } }]);
  }

  return { dependsOn };
}
