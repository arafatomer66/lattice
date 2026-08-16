import { describe, expect, it } from 'vitest';
import type { FormulaValue } from './ast.ts';
import { castResult, evaluate } from './evaluate.ts';
import { FUNCTION_NAMES } from './functions.ts';
import { parse } from './parser.ts';

function run(source: string, fields: Record<string, FormulaValue> = {}): FormulaValue {
  return evaluate(parse(source), { fields: new Map(Object.entries(fields)) });
}

describe('arithmetic', () => {
  it.each([
    ['1 + 2', 3],
    ['5 - 8', -3],
    ['3 * 4', 12],
    ['10 / 4', 2.5],
    ['10 % 3', 1],
    ['2 ^ 10', 1024],
    ['-(3 + 4)', -7],
  ])('evaluates %s', (source, expected) => {
    expect(run(source)).toBe(expected);
  });

  it('refuses to divide by zero rather than returning Infinity', () => {
    expect(() => run('1 / 0')).toThrow(/divide by zero/);
    expect(() => run('1 % 0')).toThrow(/divide by zero/);
  });

  it('returns blank when an operand is blank, rather than treating it as zero', () => {
    expect(run('{a} + 1', { a: null })).toBeNull();
    expect(run('{a} * 2', { a: null })).toBeNull();
  });
});

describe('comparison and logic', () => {
  it.each([
    ['1 = 1', true],
    ['1 != 2', true],
    ['2 > 1', true],
    ['2 >= 2', true],
    ['1 < 2', true],
    ['"a" < "b"', true],
    ['true and false', false],
    ['true or false', true],
    ['not true', false],
  ])('evaluates %s', (source, expected) => {
    expect(run(source)).toBe(expected);
  });

  it('treats two blanks as equal and a blank as unequal to a value', () => {
    expect(run('{a} = {b}', { a: null, b: null })).toBe(true);
    expect(run('{a} = 0', { a: null })).toBe(false);
  });

  it('compares a number against its own text form', () => {
    expect(run('{a} = 5', { a: '5' })).toBe(true);
  });

  it('short-circuits, so the right side never sees a blank the left ruled out', () => {
    expect(run('ISBLANK({a}) or {a} > 5', { a: null })).toBe(true);
    expect(run('not ISBLANK({a}) and {a} > 5', { a: null })).toBe(false);
  });

  it('compares dates chronologically, not as text', () => {
    expect(run('{a} < {b}', { a: new Date('2026-01-01'), b: new Date('2026-06-01') })).toBe(true);
  });
});

describe('text', () => {
  it('concatenates with &', () => {
    expect(run('"a" & "b"')).toBe('ab');
  });

  it('renders a blank as empty text when concatenating', () => {
    expect(run('"x" & {a}', { a: null })).toBe('x');
  });

  it.each([
    ['UPPER("ab")', 'AB'],
    ['LOWER("AB")', 'ab'],
    ['TRIM("  a  ")', 'a'],
    ['LEN("abcd")', 4],
    ['LEFT("abcdef", 3)', 'abc'],
    ['RIGHT("abcdef", 2)', 'ef'],
    ['MID("abcdef", 2, 3)', 'bcd'],
    ['SUBSTITUTE("a-b-c", "-", "+")', 'a+b+c'],
    ['FIND("cd", "abcdef")', 3],
    ['FIND("zz", "abcdef")', 0],
    ['CONCAT("a", 1, true)', 'a1true'],
    ['REPT("ab", 3)', 'ababab'],
  ])('evaluates %s', (source, expected) => {
    expect(run(source)).toBe(expected);
  });

  it('counts MID from 1, like every spreadsheet', () => {
    expect(run('MID("abc", 1, 1)')).toBe('a');
  });

  it('returns empty rather than the whole string for RIGHT(x, 0)', () => {
    expect(run('RIGHT("abc", 0)')).toBe('');
  });
});

describe('math functions', () => {
  it.each([
    ['ABS(-4)', 4],
    ['ROUND(3.14159, 2)', 3.14],
    ['ROUND(2.5)', 3],
    ['CEILING(1.1)', 2],
    ['FLOOR(1.9)', 1],
    ['SQRT(16)', 4],
    ['POWER(3, 3)', 27],
    ['MOD(10, 3)', 1],
    ['MIN(3, 1, 2)', 1],
    ['MAX(3, 1, 2)', 3],
    ['SUM(1, 2, 3)', 6],
    ['AVERAGE(2, 4)', 3],
  ])('evaluates %s', (source, expected) => {
    expect(run(source)).toBe(expected);
  });

  it('rounds the half-cent case the way an invoice needs it to', () => {
    expect(run('ROUND(1.005, 2)')).toBe(1.01);
    expect(run('ROUND(2.675, 2)')).toBe(2.68);
  });

  it('makes aggregates skip blanks, because a total of a half-filled column is still a total', () => {
    expect(run('SUM({a}, {b}, 3)', { a: null, b: 2 })).toBe(5);
    expect(run('AVERAGE({a}, 2, 4)', { a: null })).toBe(3);
  });

  it('returns blank when an aggregate has nothing to work with', () => {
    expect(run('SUM({a})', { a: null })).toBeNull();
  });

  it('refuses the square root of a negative rather than returning NaN', () => {
    expect(() => run('SQRT(-1)')).toThrow(/zero or more/);
  });
});

describe('logic functions', () => {
  it('picks the branch it was told to', () => {
    expect(run('IF(1 > 0, "yes", "no")')).toBe('yes');
    expect(run('IF(1 < 0, "yes", "no")')).toBe('no');
    expect(run('IF(false, "yes")')).toBeNull();
  });

  it('does not evaluate the branch it did not take', () => {
    expect(run('IF(false, 1 / 0, "safe")')).toBe('safe');
    expect(run('IF(true, "safe", 1 / 0)')).toBe('safe');
  });

  it('evaluates ISBLANK and COALESCE', () => {
    expect(run('ISBLANK({a})', { a: null })).toBe(true);
    expect(run('ISBLANK("")')).toBe(true);
    expect(run('ISBLANK(0)')).toBe(false);
    expect(run('COALESCE({a}, {b}, "fallback")', { a: null, b: null })).toBe('fallback');
  });

  it('matches a SWITCH case, and falls back to the trailing default', () => {
    expect(run('SWITCH("b", "a", 1, "b", 2)')).toBe(2);
    expect(run('SWITCH("z", "a", 1, "b", 2, 99)')).toBe(99);
    expect(run('SWITCH("z", "a", 1, "b", 2)')).toBeNull();
  });

  it('reports a wrong argument count by name', () => {
    expect(() => run('ROUND()')).toThrow(/ROUND takes 1 to 2 argument/);
    expect(() => run('ABS(1, 2)')).toThrow(/ABS takes 1 argument/);
  });

  it('reports an unknown function', () => {
    expect(() => run('VLOOKUP(1)')).toThrow(/Unknown function VLOOKUP/);
  });
});

describe('date functions', () => {
  it('reads the parts of a date', () => {
    const fields = { d: new Date('2026-03-17T00:00:00Z') };
    expect(run('YEAR({d})', fields)).toBe(2026);
    expect(run('MONTH({d})', fields)).toBe(3);
    expect(run('DAY({d})', fields)).toBe(17);
  });

  it('adds days and measures the gap', () => {
    const fields = { a: new Date('2026-01-01T00:00:00Z'), b: new Date('2026-01-31T00:00:00Z') };
    expect(run('DATEDIF({a}, {b})', fields)).toBe(30);
    expect((run('DATEADD({a}, 10)', fields) as Date).toISOString()).toBe('2026-01-11T00:00:00.000Z');
  });

  it('returns blank rather than erroring when a date input is blank', () => {
    expect(run('DATEADD({a}, 1)', { a: null })).toBeNull();
    expect(run('DATEDIF({a}, {b})', { a: null, b: new Date() })).toBeNull();
  });

  it('rejects text that is not a date', () => {
    expect(() => run('YEAR("not a date")')).toThrow(/not a date/);
  });

  it('gives TODAY no time component', () => {
    expect((run('TODAY()') as Date).toISOString()).toMatch(/T00:00:00\.000Z$/);
  });
});

describe('field references', () => {
  it('reads a field by either syntax', () => {
    expect(run('{qty} * qty', { qty: 3 })).toBe(9);
  });

  it('fails loudly on a field that is not there', () => {
    expect(() => run('{nope}')).toThrow(/no field called "nope"/);
  });

  it('reads a field whose name needs braces', () => {
    expect(run('{unit price} * 2', { 'unit price': 4 })).toBe(8);
  });
});

describe('castResult', () => {
  it.each([
    [3.7, 'integer', 4],
    [3.2, 'decimal', 3.2],
    ['5', 'currency', 5],
    [1, 'boolean', true],
    ['abc', 'text', 'abc'],
    [true, 'text', 'true'],
  ])('casts %s to %s', (value, type, expected) => {
    expect(castResult(value as never, type)).toBe(expected);
  });

  it('formats dates for the column they are going into', () => {
    const date = new Date('2026-03-17T12:30:00Z');
    expect(castResult(date, 'date')).toBe('2026-03-17');
    expect(castResult(date, 'datetime')).toBe('2026-03-17T12:30:00.000Z');
  });

  it('keeps blank as blank for every type', () => {
    for (const type of ['integer', 'text', 'boolean', 'date']) {
      expect(castResult(null, type)).toBeNull();
    }
  });

  it('turns an unparseable date into blank rather than an invalid one', () => {
    expect(castResult('not a date', 'date')).toBeNull();
  });
});

describe('the function library', () => {
  it('exposes its names for the designer to list', () => {
    expect(FUNCTION_NAMES.length).toBeGreaterThanOrEqual(24);
    expect(FUNCTION_NAMES).toContain('ROUND');
    expect(FUNCTION_NAMES).toEqual([...FUNCTION_NAMES].sort());
  });
});
