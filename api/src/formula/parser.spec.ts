import { describe, expect, it } from 'vitest';
import { FormulaError } from './ast.ts';
import { parse, referencedFields, tokenize } from './parser.ts';

describe('tokenize', () => {
  it('reads numbers, strings and identifiers', () => {
    expect(tokenize('1 + "a" + b').map((t) => t.type)).toEqual([
      'number', 'operator', 'string', 'operator', 'identifier', 'end',
    ]);
  });

  it('reads a braced field reference including spaces', () => {
    expect(tokenize('{unit price}')[0]).toMatchObject({ type: 'field', value: 'unit price' });
  });

  it('normalises the operator spellings people actually type', () => {
    const values = tokenize('a <> b && c || d ! e').filter((t) => t.type === 'operator').map((t) => t.value);
    expect(values).toEqual(['!=', 'and', 'or', 'not']);
  });

  it('treats the word operators case-insensitively', () => {
    expect(tokenize('a AND b OR NOT c').filter((t) => t.type === 'operator').map((t) => t.value))
      .toEqual(['and', 'or', 'not']);
  });

  it('handles escapes inside a string', () => {
    expect(tokenize(String.raw`"say \"hi\""`)[0]?.value).toBe('say "hi"');
  });

  it('reports the position of an unclosed brace', () => {
    expect(() => tokenize('1 + {qty')).toThrow(/Unclosed \{/);
  });

  it('rejects an unclosed string', () => {
    expect(() => tokenize('"abc')).toThrow(/Unclosed string/);
  });

  it('rejects a number with two decimal points', () => {
    expect(() => tokenize('1.2.3')).toThrow(/not a valid number/);
  });

  it('rejects a character that means nothing', () => {
    expect(() => tokenize('a # b')).toThrow(/Unexpected character "#"/);
  });
});

describe('parse', () => {
  it('respects arithmetic precedence', () => {
    expect(parse('1 + 2 * 3')).toEqual({
      kind: 'binary', op: '+',
      left: { kind: 'literal', value: 1 },
      right: {
        kind: 'binary', op: '*',
        left: { kind: 'literal', value: 2 },
        right: { kind: 'literal', value: 3 },
      },
    });
  });

  it('lets parentheses override it', () => {
    expect(parse('(1 + 2) * 3')).toMatchObject({ op: '*', left: { op: '+' } });
  });

  it('makes ^ right-associative, so 2^3^2 is 2^(3^2)', () => {
    expect(parse('2 ^ 3 ^ 2')).toMatchObject({ op: '^', right: { op: '^' } });
  });

  it('binds comparison looser than arithmetic', () => {
    expect(parse('1 + 2 > 2')).toMatchObject({ op: '>', left: { op: '+' } });
  });

  it('binds and tighter than or', () => {
    expect(parse('a or b and c')).toMatchObject({ op: 'or', right: { op: 'and' } });
  });

  it('parses unary minus and not', () => {
    expect(parse('-5')).toEqual({ kind: 'unary', op: '-', operand: { kind: 'literal', value: 5 } });
    expect(parse('not a')).toMatchObject({ kind: 'unary', op: 'not' });
  });

  it('reads a bare identifier as a field', () => {
    expect(parse('qty')).toEqual({ kind: 'field', name: 'qty' });
  });

  it('reads an identifier followed by a paren as a function call', () => {
    expect(parse('ROUND(a, 2)')).toEqual({
      kind: 'call', name: 'ROUND',
      args: [{ kind: 'field', name: 'a' }, { kind: 'literal', value: 2 }],
    });
  });

  it('uppercases function names so round() and ROUND() are the same', () => {
    expect(parse('round(1)')).toMatchObject({ name: 'ROUND' });
  });

  it('parses a call with no arguments', () => {
    expect(parse('TODAY()')).toEqual({ kind: 'call', name: 'TODAY', args: [] });
  });

  it('parses nested calls', () => {
    expect(parse('IF(ISBLANK(a), 0, a)')).toMatchObject({
      name: 'IF',
      args: [{ name: 'ISBLANK' }, { value: 0 }, { name: 'a' }],
    });
  });

  it('reads the literal keywords', () => {
    expect(parse('true')).toEqual({ kind: 'literal', value: true });
    expect(parse('FALSE')).toEqual({ kind: 'literal', value: false });
    expect(parse('blank')).toEqual({ kind: 'literal', value: null });
  });

  it.each([
    ['', /empty/],
    ['1 +', /incomplete/],
    ['(1', /Expected "\)"/],
    ['1 2', /Unexpected "2"/],
    ['* 3', /needs a value before it/],
    ['ROUND(1', /to close the function call/],
  ])('rejects %j', (source, message) => {
    expect(() => parse(source)).toThrow(message);
  });

  it('carries a position on a syntax error, so the designer can point at it', () => {
    try {
      parse('1 + + ');
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(FormulaError);
      expect((error as FormulaError).position).toBeGreaterThan(0);
    }
  });
});

describe('referencedFields', () => {
  it('finds every field, deduplicated', () => {
    expect(referencedFields(parse('{a} + b * {a} + ROUND(c, 2)')).sort()).toEqual(['a', 'b', 'c']);
  });

  it('finds none in a constant expression', () => {
    expect(referencedFields(parse('1 + 2'))).toEqual([]);
  });

  it('does not mistake a function name for a field', () => {
    expect(referencedFields(parse('TODAY()'))).toEqual([]);
  });
});
