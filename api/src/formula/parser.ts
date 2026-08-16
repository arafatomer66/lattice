/**
 * Tokeniser and parser for formula expressions.
 *
 * A Pratt parser, because precedence climbing keeps the operator table in one
 * readable place rather than spread across a grammar of nested functions.
 *
 * Field references take two forms: a bare `qty` for names that look like
 * identifiers, and a braced `{unit price}` for everything else. Both resolve to
 * a column's physical name, not its label — labels change, columns do not.
 */

import { FormulaError, type BinaryOp, type Node } from './ast.ts';

type TokenType =
  | 'number' | 'string' | 'identifier' | 'field'
  | 'operator' | 'lparen' | 'rparen' | 'comma' | 'end';

interface Token {
  type: TokenType;
  value: string;
  position: number;
}

const OPERATOR_CHARS = new Set(['+', '-', '*', '/', '%', '^', '&', '=', '!', '<', '>', '|']);
const THREE_CHAR: readonly string[] = [];
const TWO_CHAR = new Set(['!=', '<>', '<=', '>=']);

const WORD_OPERATORS: Record<string, BinaryOp | 'not'> = {
  and: 'and',
  or: 'or',
  not: 'not',
};

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  const isDigit = (c: string): boolean => c >= '0' && c <= '9';
  const isIdentStart = (c: string): boolean => /[A-Za-z_]/.test(c);
  const isIdentPart = (c: string): boolean => /[A-Za-z0-9_]/.test(c);

  while (i < source.length) {
    const char = source[i]!;

    if (/\s/.test(char)) {
      i += 1;
      continue;
    }

    if (char === '(') { tokens.push({ type: 'lparen', value: char, position: i }); i += 1; continue; }
    if (char === ')') { tokens.push({ type: 'rparen', value: char, position: i }); i += 1; continue; }
    if (char === ',') { tokens.push({ type: 'comma', value: char, position: i }); i += 1; continue; }

    // {braced field reference}
    if (char === '{') {
      const close = source.indexOf('}', i);
      if (close === -1) throw new FormulaError('Unclosed { in field reference', i);
      const name = source.slice(i + 1, close).trim();
      if (name === '') throw new FormulaError('Empty field reference', i);
      tokens.push({ type: 'field', value: name, position: i });
      i = close + 1;
      continue;
    }

    // "string" or 'string'
    if (char === '"' || char === "'") {
      let value = '';
      let j = i + 1;
      while (j < source.length && source[j] !== char) {
        if (source[j] === '\\' && j + 1 < source.length) {
          value += source[j + 1];
          j += 2;
          continue;
        }
        value += source[j];
        j += 1;
      }
      if (j >= source.length) throw new FormulaError('Unclosed string', i);
      tokens.push({ type: 'string', value, position: i });
      i = j + 1;
      continue;
    }

    if (isDigit(char) || (char === '.' && isDigit(source[i + 1] ?? ''))) {
      let j = i;
      while (j < source.length && (isDigit(source[j]!) || source[j] === '.')) j += 1;
      const text = source.slice(i, j);
      if ((text.match(/\./g) ?? []).length > 1) {
        throw new FormulaError(`"${text}" is not a valid number`, i);
      }
      tokens.push({ type: 'number', value: text, position: i });
      i = j;
      continue;
    }

    if (isIdentStart(char)) {
      let j = i;
      while (j < source.length && isIdentPart(source[j]!)) j += 1;
      const text = source.slice(i, j);
      const word = text.toLowerCase();
      tokens.push({
        type: word in WORD_OPERATORS ? 'operator' : 'identifier',
        value: word in WORD_OPERATORS ? word : text,
        position: i,
      });
      i = j;
      continue;
    }

    if (OPERATOR_CHARS.has(char)) {
      const three = source.slice(i, i + 3);
      const two = source.slice(i, i + 2);

      if (THREE_CHAR.includes(three)) {
        tokens.push({ type: 'operator', value: three, position: i });
        i += 3;
        continue;
      }
      if (TWO_CHAR.has(two)) {
        tokens.push({ type: 'operator', value: two === '<>' ? '!=' : two, position: i });
        i += 2;
        continue;
      }
      if (two === '&&' || two === '||') {
        tokens.push({ type: 'operator', value: two === '&&' ? 'and' : 'or', position: i });
        i += 2;
        continue;
      }
      if (char === '!') {
        tokens.push({ type: 'operator', value: 'not', position: i });
        i += 1;
        continue;
      }
      // A single | is never valid; only the || spelling of OR is.
      if (char === '|') {
        throw new FormulaError('Use "or" or "||" to combine conditions', i);
      }
      tokens.push({ type: 'operator', value: char, position: i });
      i += 1;
      continue;
    }

    throw new FormulaError(`Unexpected character "${char}"`, i);
  }

  tokens.push({ type: 'end', value: '', position: source.length });
  return tokens;
}

/** Binding power per operator. Higher binds tighter. */
const PRECEDENCE: Record<string, number> = {
  or: 1,
  and: 2,
  '=': 3, '!=': 3, '<': 3, '<=': 3, '>': 3, '>=': 3,
  '&': 4,
  '+': 5, '-': 5,
  '*': 6, '/': 6, '%': 6,
  '^': 7,
};

/** `^` is the only right-associative operator, so 2^3^2 is 2^(3^2). */
const RIGHT_ASSOCIATIVE = new Set(['^']);

export function parse(source: string): Node {
  const tokens = tokenize(source);
  let position = 0;

  const peek = (): Token => tokens[position]!;
  const next = (): Token => tokens[position++]!;

  function expect(type: TokenType, what: string): Token {
    const token = peek();
    if (token.type !== type) {
      throw new FormulaError(`Expected ${what}`, token.position);
    }
    return next();
  }

  function parsePrimary(): Node {
    const token = next();

    switch (token.type) {
      case 'number':
        return { kind: 'literal', value: Number(token.value) };
      case 'string':
        return { kind: 'literal', value: token.value };
      case 'field':
        return { kind: 'field', name: token.value };

      case 'identifier': {
        // An identifier followed by ( is a call; anything else is a field.
        if (peek().type === 'lparen') {
          next();
          const args: Node[] = [];
          if (peek().type !== 'rparen') {
            do {
              args.push(parseExpression(0));
            } while (peek().type === 'comma' && next());
          }
          expect('rparen', '")" to close the function call');
          return { kind: 'call', name: token.value.toUpperCase(), args };
        }

        const word = token.value.toLowerCase();
        if (word === 'true' || word === 'false') {
          return { kind: 'literal', value: word === 'true' };
        }
        if (word === 'null' || word === 'blank') {
          return { kind: 'literal', value: null };
        }
        return { kind: 'field', name: token.value };
      }

      case 'lparen': {
        const inner = parseExpression(0);
        expect('rparen', '")"');
        return inner;
      }

      case 'operator': {
        if (token.value === '-') return { kind: 'unary', op: '-', operand: parseExpression(8) };
        if (token.value === '+') return parseExpression(8);
        if (token.value === 'not') return { kind: 'unary', op: 'not', operand: parseExpression(8) };
        throw new FormulaError(`"${token.value}" needs a value before it`, token.position);
      }

      case 'end':
        throw new FormulaError('Expression is incomplete', token.position);

      default:
        throw new FormulaError(`Unexpected "${token.value}"`, token.position);
    }
  }

  function parseExpression(minPrecedence: number): Node {
    let left = parsePrimary();

    for (;;) {
      const token = peek();
      if (token.type !== 'operator') break;

      const precedence = PRECEDENCE[token.value];
      if (precedence === undefined || precedence < minPrecedence) break;

      next();
      const nextMin = RIGHT_ASSOCIATIVE.has(token.value) ? precedence : precedence + 1;
      left = { kind: 'binary', op: token.value as BinaryOp, left, right: parseExpression(nextMin) };
    }

    return left;
  }

  if (source.trim() === '') throw new FormulaError('Expression is empty', 0);

  const result = parseExpression(0);
  const trailing = peek();
  if (trailing.type !== 'end') {
    throw new FormulaError(`Unexpected "${trailing.value}" after the expression`, trailing.position);
  }
  return result;
}

/** Every field this expression reads, deduplicated. */
export function referencedFields(node: Node): string[] {
  const found = new Set<string>();

  const walk = (n: Node): void => {
    switch (n.kind) {
      case 'field':
        found.add(n.name);
        break;
      case 'unary':
        walk(n.operand);
        break;
      case 'binary':
        walk(n.left);
        walk(n.right);
        break;
      case 'call':
        n.args.forEach(walk);
        break;
      case 'literal':
        break;
    }
  };

  walk(node);
  return [...found];
}
