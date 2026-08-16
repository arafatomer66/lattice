/**
 * The expression AST, and the value domain expressions evaluate in.
 *
 * Formula values are deliberately a small closed set. A formula can produce a
 * number, some text, a boolean, a date or nothing — anything richer would have
 * to be stored somewhere, and formula fields are plain columns.
 */

export type FormulaValue = number | string | boolean | Date | null;

export type Node =
  | { kind: 'literal'; value: FormulaValue }
  | { kind: 'field'; name: string }
  | { kind: 'unary'; op: '-' | 'not'; operand: Node }
  | { kind: 'binary'; op: BinaryOp; left: Node; right: Node }
  | { kind: 'call'; name: string; args: Node[] };

export type BinaryOp =
  | '+' | '-' | '*' | '/' | '%' | '^'
  | '&'
  | '=' | '!=' | '<' | '<=' | '>' | '>='
  | 'and' | 'or';

/**
 * Raised for anything wrong with an expression — a syntax error, an unknown
 * function, a bad argument count, a reference to a field that is not there.
 *
 * `position` is a character offset into the source, so the designer can put a
 * caret under the problem instead of showing a bare message.
 */
export class FormulaError extends Error {
  readonly position: number | null;

  constructor(message: string, position: number | null = null) {
    super(message);
    this.name = 'FormulaError';
    this.position = position;
  }
}
