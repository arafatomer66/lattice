/**
 * The function library.
 *
 * Coercion rules are stated once here and used everywhere: blank is contagious
 * for arithmetic (blank + 1 is blank, not 1), because a formula over a
 * half-filled record should read as "not yet" rather than quietly inventing a
 * zero. The aggregate functions are the exception — SUM and friends skip blanks,
 * which is what people expect from a total.
 */

import { FormulaError, type FormulaValue } from './ast.ts';

export interface FunctionDef {
  readonly minArgs: number;
  /** null means variadic. */
  readonly maxArgs: number | null;
  /** Arguments are evaluated before the call, except where laziness matters. */
  readonly call: (args: FormulaValue[]) => FormulaValue;
  /** IF and friends must not evaluate the branch they do not take. */
  readonly lazy?: boolean;
}

// ---------------------------------------------------------------------------
// Coercion
// ---------------------------------------------------------------------------

export function isBlank(value: FormulaValue): boolean {
  return value === null || value === '';
}

export function toNumber(value: FormulaValue): number | null {
  if (isBlank(value)) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();

  const parsed = Number(String(value).trim());
  if (Number.isNaN(parsed)) {
    throw new FormulaError(`"${String(value)}" is not a number`);
  }
  return parsed;
}

export function toText(value: FormulaValue): string {
  if (value === null) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

/** Blank, zero and empty text are false; everything else is true. */
export function toBoolean(value: FormulaValue): boolean {
  if (isBlank(value)) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (value instanceof Date) return true;
  return String(value).toLowerCase() !== 'false';
}

export function toDate(value: FormulaValue): Date | null {
  if (isBlank(value)) return null;
  if (value instanceof Date) return value;
  if (typeof value === 'number') return new Date(value);

  const parsed = new Date(String(value));
  if (Number.isNaN(parsed.getTime())) {
    throw new FormulaError(`"${String(value)}" is not a date`);
  }
  return parsed;
}

function requireDate(value: FormulaValue, fn: string): Date {
  const date = toDate(value);
  if (date === null) throw new FormulaError(`${fn} needs a date`);
  return date;
}

const DAY_MS = 86_400_000;

/** Numeric functions return blank when any input is blank, rather than treating it as zero. */
function numeric(fn: (...numbers: number[]) => number) {
  return (args: FormulaValue[]): FormulaValue => {
    const numbers: number[] = [];
    for (const arg of args) {
      const n = toNumber(arg);
      if (n === null) return null;
      numbers.push(n);
    }
    return fn(...numbers);
  };
}

/** Aggregates skip blanks instead, because a total of a half-filled column is still a total. */
function aggregate(fn: (numbers: number[]) => FormulaValue) {
  return (args: FormulaValue[]): FormulaValue => {
    const numbers = args.map(toNumber).filter((n): n is number => n !== null);
    return numbers.length === 0 ? null : fn(numbers);
  };
}

function round(value: number, places: number): number {
  const factor = 10 ** places;
  // Nudge before rounding: 1.005 is stored as 1.00499999…, and rounding it to
  // 1.00 is technically correct and universally reported as a bug.
  return Math.round((value + Number.EPSILON * Math.sign(value) * Math.abs(value)) * factor) / factor;
}

// ---------------------------------------------------------------------------
// The library
// ---------------------------------------------------------------------------

export const FUNCTIONS: Record<string, FunctionDef> = {
  // -- Math ---------------------------------------------------------------
  ABS: { minArgs: 1, maxArgs: 1, call: numeric((n) => Math.abs(n)) },
  ROUND: {
    minArgs: 1,
    maxArgs: 2,
    call: (args) => {
      const value = toNumber(args[0] ?? null);
      if (value === null) return null;
      return round(value, toNumber(args[1] ?? 0) ?? 0);
    },
  },
  CEILING: { minArgs: 1, maxArgs: 1, call: numeric((n) => Math.ceil(n)) },
  FLOOR: { minArgs: 1, maxArgs: 1, call: numeric((n) => Math.floor(n)) },
  SQRT: {
    minArgs: 1, maxArgs: 1,
    call: numeric((n) => {
      if (n < 0) throw new FormulaError('SQRT needs a value of zero or more');
      return Math.sqrt(n);
    }),
  },
  POWER: { minArgs: 2, maxArgs: 2, call: numeric((base, exponent) => base ** exponent) },
  MOD: {
    minArgs: 2, maxArgs: 2,
    call: numeric((a, b) => {
      if (b === 0) throw new FormulaError('MOD cannot divide by zero');
      return a % b;
    }),
  },
  MIN: { minArgs: 1, maxArgs: null, call: aggregate((ns) => Math.min(...ns)) },
  MAX: { minArgs: 1, maxArgs: null, call: aggregate((ns) => Math.max(...ns)) },
  SUM: { minArgs: 1, maxArgs: null, call: aggregate((ns) => ns.reduce((a, b) => a + b, 0)) },
  AVERAGE: {
    minArgs: 1, maxArgs: null,
    call: aggregate((ns) => ns.reduce((a, b) => a + b, 0) / ns.length),
  },

  // -- Text ---------------------------------------------------------------
  CONCAT: { minArgs: 1, maxArgs: null, call: (args) => args.map(toText).join('') },
  UPPER: { minArgs: 1, maxArgs: 1, call: (args) => toText(args[0] ?? null).toUpperCase() },
  LOWER: { minArgs: 1, maxArgs: 1, call: (args) => toText(args[0] ?? null).toLowerCase() },
  TRIM: { minArgs: 1, maxArgs: 1, call: (args) => toText(args[0] ?? null).trim() },
  LEN: { minArgs: 1, maxArgs: 1, call: (args) => toText(args[0] ?? null).length },
  LEFT: {
    minArgs: 2, maxArgs: 2,
    call: (args) => toText(args[0] ?? null).slice(0, Math.max(toNumber(args[1] ?? 0) ?? 0, 0)),
  },
  RIGHT: {
    minArgs: 2, maxArgs: 2,
    call: (args) => {
      const count = Math.max(toNumber(args[1] ?? 0) ?? 0, 0);
      return count === 0 ? '' : toText(args[0] ?? null).slice(-count);
    },
  },
  MID: {
    minArgs: 3, maxArgs: 3,
    call: (args) => {
      // 1-based, like every spreadsheet the people writing these have used.
      const start = Math.max((toNumber(args[1] ?? 1) ?? 1) - 1, 0);
      const length = Math.max(toNumber(args[2] ?? 0) ?? 0, 0);
      return toText(args[0] ?? null).slice(start, start + length);
    },
  },
  SUBSTITUTE: {
    minArgs: 3, maxArgs: 3,
    call: (args) => toText(args[0] ?? null).replaceAll(toText(args[1] ?? null), toText(args[2] ?? null)),
  },
  FIND: {
    minArgs: 2, maxArgs: 2,
    call: (args) => toText(args[1] ?? null).indexOf(toText(args[0] ?? null)) + 1,
  },
  REPT: {
    minArgs: 2, maxArgs: 2,
    call: (args) => toText(args[0] ?? null).repeat(Math.max(toNumber(args[1] ?? 0) ?? 0, 0)),
  },

  // -- Logic --------------------------------------------------------------
  IF: {
    minArgs: 2, maxArgs: 3, lazy: true,
    call: (args) => (toBoolean(args[0] ?? null) ? (args[1] ?? null) : (args[2] ?? null)),
  },
  AND: { minArgs: 1, maxArgs: null, call: (args) => args.every(toBoolean) },
  OR: { minArgs: 1, maxArgs: null, call: (args) => args.some(toBoolean) },
  NOT: { minArgs: 1, maxArgs: 1, call: (args) => !toBoolean(args[0] ?? null) },
  ISBLANK: { minArgs: 1, maxArgs: 1, call: (args) => isBlank(args[0] ?? null) },
  COALESCE: {
    minArgs: 1, maxArgs: null,
    call: (args) => args.find((a) => !isBlank(a)) ?? null,
  },
  SWITCH: {
    minArgs: 3, maxArgs: null, lazy: true,
    call: (args) => {
      const subject = args[0] ?? null;
      // pairs of (match, result), with an optional trailing default
      for (let i = 1; i + 1 < args.length; i += 2) {
        if (toText(args[i] ?? null) === toText(subject)) return args[i + 1] ?? null;
      }
      return args.length % 2 === 0 ? (args[args.length - 1] ?? null) : null;
    },
  },

  // -- Date ---------------------------------------------------------------
  TODAY: { minArgs: 0, maxArgs: 0, call: () => new Date(new Date().toISOString().slice(0, 10)) },
  NOW: { minArgs: 0, maxArgs: 0, call: () => new Date() },
  YEAR: { minArgs: 1, maxArgs: 1, call: (args) => requireDate(args[0] ?? null, 'YEAR').getUTCFullYear() },
  MONTH: { minArgs: 1, maxArgs: 1, call: (args) => requireDate(args[0] ?? null, 'MONTH').getUTCMonth() + 1 },
  DAY: { minArgs: 1, maxArgs: 1, call: (args) => requireDate(args[0] ?? null, 'DAY').getUTCDate() },
  DATEADD: {
    minArgs: 2, maxArgs: 2,
    call: (args) => {
      const date = toDate(args[0] ?? null);
      if (date === null) return null;
      return new Date(date.getTime() + (toNumber(args[1] ?? 0) ?? 0) * DAY_MS);
    },
  },
  DATEDIF: {
    minArgs: 2, maxArgs: 2,
    call: (args) => {
      const from = toDate(args[0] ?? null);
      const to = toDate(args[1] ?? null);
      if (from === null || to === null) return null;
      return Math.round((to.getTime() - from.getTime()) / DAY_MS);
    },
  },

  // -- Conversion ---------------------------------------------------------
  VALUE: { minArgs: 1, maxArgs: 1, call: (args) => toNumber(args[0] ?? null) },
  TEXT: { minArgs: 1, maxArgs: 1, call: (args) => toText(args[0] ?? null) },
};

export const FUNCTION_NAMES = Object.keys(FUNCTIONS).sort();

export function lookupFunction(name: string): FunctionDef {
  const fn = FUNCTIONS[name];
  if (fn === undefined) {
    throw new FormulaError(`Unknown function ${name}`);
  }
  return fn;
}

export function assertArity(name: string, def: FunctionDef, count: number): void {
  if (count < def.minArgs || (def.maxArgs !== null && count > def.maxArgs)) {
    const expected =
      def.maxArgs === null
        ? `at least ${def.minArgs}`
        : def.minArgs === def.maxArgs
          ? `${def.minArgs}`
          : `${def.minArgs} to ${def.maxArgs}`;
    throw new FormulaError(`${name} takes ${expected} argument(s), got ${count}`);
  }
}
