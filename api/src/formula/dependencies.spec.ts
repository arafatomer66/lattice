import { describe, expect, it } from 'vitest';
import { field } from '../testing/fixtures.ts';
import type { FieldDef, FieldType } from '../metadata/types.ts';
import type { FormulaValue } from './ast.ts';
import { compile, computeFormulas, validateExpression } from './dependencies.ts';

function formula(name: string, expression: string, resultType: FieldType = 'decimal'): FieldDef {
  return field({
    physicalName: name,
    label: name,
    type: 'formula',
    options: { expression, resultType: resultType as never },
  });
}

const qty = field({ physicalName: 'qty', label: 'Qty', type: 'integer' });
const price = field({ physicalName: 'price', label: 'Price', type: 'currency' });

describe('compile', () => {
  it('orders a formula after the formula it reads', () => {
    const fields = [
      qty, price,
      formula('total_with_tax', '{total} * 1.2'),
      formula('total', '{qty} * {price}'),
    ];
    expect(compile(fields).map((c) => c.field.physicalName)).toEqual(['total', 'total_with_tax']);
  });

  it('handles a chain three deep', () => {
    const fields = [
      qty,
      formula('c', '{b} + 1'),
      formula('b', '{a} + 1'),
      formula('a', '{qty} + 1'),
    ];
    expect(compile(fields).map((c) => c.field.physicalName)).toEqual(['a', 'b', 'c']);
  });

  it('does not constrain order on a plain column, which is already there', () => {
    expect(compile([qty, formula('a', '{qty} * 2')])).toHaveLength(1);
  });

  it('names both formulas when they depend on each other', () => {
    const fields = [formula('a', '{b} + 1'), formula('b', '{a} + 1')];
    expect(() => compile(fields)).toThrow(/depend on each other: a → b → a/);
  });

  it('catches a cycle that closes through a third formula', () => {
    const fields = [formula('a', '{b}'), formula('b', '{c}'), formula('c', '{a}')];
    expect(() => compile(fields)).toThrow(/depend on each other/);
  });

  it('catches a formula that refers to itself', () => {
    expect(() => compile([formula('a', '{a} + 1')])).toThrow(/refers to itself/);
  });

  it('refuses a reference to a field that is not on the table', () => {
    expect(() => compile([qty, formula('a', '{nope}')])).toThrow(/"nope", which is not a field/);
  });

  it('refuses a formula with no expression', () => {
    const empty = field({ physicalName: 'a', label: 'A', type: 'formula', options: { resultType: 'text' } });
    expect(() => compile([empty])).toThrow(/has no expression/);
  });

  it('returns nothing for a table with no formulas', () => {
    expect(compile([qty, price])).toEqual([]);
  });
});

describe('computeFormulas', () => {
  const values = (entries: Record<string, FormulaValue>) =>
    new Map<string, FormulaValue>(Object.entries(entries));

  it('computes a single formula', () => {
    const fields = [qty, price, formula('total', '{qty} * {price}')];
    expect(computeFormulas(fields, values({ qty: 3, price: 10 })).get('total')).toBe(30);
  });

  it('feeds one formula result into the next', () => {
    const fields = [
      qty, price,
      formula('total_with_tax', 'ROUND({total} * 1.2, 2)'),
      formula('total', '{qty} * {price}'),
    ];
    const result = computeFormulas(fields, values({ qty: 2, price: 10.5 }));
    expect(result.get('total')).toBe(21);
    expect(result.get('total_with_tax')).toBe(25.2);
  });

  it('treats a field absent from the row as blank rather than failing', () => {
    const fields = [qty, price, formula('total', '{qty} * {price}')];
    expect(computeFormulas(fields, values({ qty: 3 })).get('total')).toBeNull();
  });

  it('casts each result to its declared type', () => {
    const fields = [
      qty,
      formula('rounded', '{qty} / 2', 'integer'),
      formula('label', '"Qty: " & {qty}', 'text'),
      formula('big', '{qty} > 2', 'boolean'),
    ];
    const result = computeFormulas(fields, values({ qty: 5 }));
    expect(result.get('rounded')).toBe(3);
    expect(result.get('label')).toBe('Qty: 5');
    expect(result.get('big')).toBe(true);
  });

  it('names the field when an expression fails at runtime', () => {
    const fields = [qty, formula('bad', '{qty} / 0')];
    expect(() => computeFormulas(fields, values({ qty: 1 }))).toThrow(
      /"bad" could not be calculated: Cannot divide by zero/,
    );
  });

  it('does nothing when there are no formulas', () => {
    expect(computeFormulas([qty, price], values({ qty: 1 })).size).toBe(0);
  });
});

describe('validateExpression', () => {
  const self = formula('total', '{qty} * {price}');

  it('accepts a valid expression and reports what it reads', () => {
    expect(validateExpression('{qty} * {price}', [qty, price, self], self).dependsOn.sort())
      .toEqual(['price', 'qty']);
  });

  it('rejects a syntax error', () => {
    expect(() => validateExpression('{qty} *', [qty, price])).toThrow(/incomplete/);
  });

  it('rejects a reference to a field that is not there', () => {
    expect(() => validateExpression('{nope}', [qty, price])).toThrow(/no field called "nope"/);
  });

  it('rejects a self reference', () => {
    expect(() => validateExpression('{total} + 1', [qty, self], self)).toThrow(/refers to itself/);
  });

  it('rejects an edit that would close a cycle through another formula', () => {
    const other = formula('other', '{total} + 1');
    expect(() => validateExpression('{other} + 1', [qty, other, self], self))
      .toThrow(/depend on each other/);
  });

  it('allows an edit that keeps the graph acyclic', () => {
    const other = formula('other', '{qty} + 1');
    expect(() => validateExpression('{other} * 2', [qty, other, self], self)).not.toThrow();
  });
});
