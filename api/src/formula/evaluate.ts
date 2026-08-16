/**
 * Evaluating an AST against one row.
 *
 * Every formula is evaluated per row, in JavaScript, and the result is written
 * into a plain column on save. It is not pushed down into SQL: a formula can
 * call TODAY(), and a stored generated column that changes meaning overnight is
 * a support ticket waiting to happen.
 */

import { FormulaError, type FormulaValue, type Node } from './ast.ts';
import {
  assertArity,
  isBlank,
  lookupFunction,
  toBoolean,
  toNumber,
  toText,
} from './functions.ts';

export interface EvalContext {
  /** physicalName -> current value for the row being evaluated. */
  readonly fields: ReadonlyMap<string, FormulaValue>;
}

/** Ordering comparison, which has to work for numbers, text and dates alike. */
function compare(left: FormulaValue, right: FormulaValue): number {
  if (left instanceof Date || right instanceof Date) {
    const a = left instanceof Date ? left.getTime() : (toNumber(left) ?? 0);
    const b = right instanceof Date ? right.getTime() : (toNumber(right) ?? 0);
    return a === b ? 0 : a < b ? -1 : 1;
  }

  if (typeof left === 'number' || typeof right === 'number') {
    const a = toNumber(left) ?? 0;
    const b = toNumber(right) ?? 0;
    return a === b ? 0 : a < b ? -1 : 1;
  }

  const a = toText(left);
  const b = toText(right);
  return a === b ? 0 : a < b ? -1 : 1;
}

function equals(left: FormulaValue, right: FormulaValue): boolean {
  if (isBlank(left) || isBlank(right)) return isBlank(left) && isBlank(right);
  if (left instanceof Date || right instanceof Date) return compare(left, right) === 0;
  if (typeof left === 'boolean' || typeof right === 'boolean') {
    return toBoolean(left) === toBoolean(right);
  }
  if (typeof left === 'number' || typeof right === 'number') {
    return (toNumber(left) ?? null) === (toNumber(right) ?? null);
  }
  return toText(left) === toText(right);
}

/** Arithmetic returns blank when either side is blank, rather than inventing a zero. */
function arithmetic(op: string, left: FormulaValue, right: FormulaValue): FormulaValue {
  const a = toNumber(left);
  const b = toNumber(right);
  if (a === null || b === null) return null;

  switch (op) {
    case '+': return a + b;
    case '-': return a - b;
    case '*': return a * b;
    case '/':
      if (b === 0) throw new FormulaError('Cannot divide by zero');
      return a / b;
    case '%':
      if (b === 0) throw new FormulaError('Cannot divide by zero');
      return a % b;
    case '^': return a ** b;
    default:
      throw new FormulaError(`Unknown operator ${op}`);
  }
}

export function evaluate(node: Node, context: EvalContext): FormulaValue {
  switch (node.kind) {
    case 'literal':
      return node.value;

    case 'field': {
      if (!context.fields.has(node.name)) {
        throw new FormulaError(`There is no field called "${node.name}"`);
      }
      return context.fields.get(node.name) ?? null;
    }

    case 'unary': {
      if (node.op === 'not') return !toBoolean(evaluate(node.operand, context));
      const value = toNumber(evaluate(node.operand, context));
      return value === null ? null : -value;
    }

    case 'binary': {
      // Short-circuit, so `ISBLANK({x}) OR {x} > 5` never evaluates the right
      // side against a blank it just established.
      if (node.op === 'and') {
        return toBoolean(evaluate(node.left, context)) ? toBoolean(evaluate(node.right, context)) : false;
      }
      if (node.op === 'or') {
        return toBoolean(evaluate(node.left, context)) ? true : toBoolean(evaluate(node.right, context));
      }

      const left = evaluate(node.left, context);
      const right = evaluate(node.right, context);

      switch (node.op) {
        case '&': return toText(left) + toText(right);
        case '=': return equals(left, right);
        case '!=': return !equals(left, right);
        case '<': return compare(left, right) < 0;
        case '<=': return compare(left, right) <= 0;
        case '>': return compare(left, right) > 0;
        case '>=': return compare(left, right) >= 0;
        default: return arithmetic(node.op, left, right);
      }
    }

    case 'call': {
      const def = lookupFunction(node.name);
      assertArity(node.name, def, node.args.length);

      if (node.name === 'IF') {
        return toBoolean(evaluate(node.args[0]!, context))
          ? evaluate(node.args[1]!, context)
          : node.args[2] === undefined ? null : evaluate(node.args[2], context);
      }

      return def.call(node.args.map((arg) => evaluate(arg, context)));
    }
  }
}

/**
 * Coerce a formula result into the shape its declared type needs before it goes
 * into a bind parameter.
 */
export function castResult(value: FormulaValue, resultType: string): unknown {
  if (value === null) return null;

  switch (resultType) {
    case 'integer': {
      const n = toNumber(value);
      return n === null ? null : Math.round(n);
    }
    case 'decimal':
    case 'currency':
      return toNumber(value);
    case 'boolean':
      return toBoolean(value);
    case 'date': {
      const date = value instanceof Date ? value : new Date(toText(value));
      return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
    }
    case 'datetime': {
      const date = value instanceof Date ? value : new Date(toText(value));
      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }
    default:
      return toText(value);
  }
}
