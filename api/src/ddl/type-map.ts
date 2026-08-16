import type { FieldDef, FieldType } from '../metadata/types.ts';
import { quoteIdent, quoteLiteral } from './identifiers.ts';

/**
 * Field type -> Postgres type, plus the rules for moving between them.
 *
 * `select` is text + CHECK rather than a native enum: altering a Postgres enum
 * is a schema change, and users add choices to a dropdown constantly.
 */

const DEFAULT_DECIMAL_PRECISION = 18;
const DEFAULT_DECIMAL_SCALE = 4;

export function pgType(field: FieldDef): string {
  switch (field.type) {
    case 'text':
    case 'longText':
    case 'email':
    case 'url':
    case 'phone':
    case 'select':
      return 'text';
    case 'multiSelect':
      return 'text[]';
    case 'integer':
      return 'bigint';
    case 'decimal': {
      const p = field.options.precision ?? DEFAULT_DECIMAL_PRECISION;
      const s = field.options.scale ?? DEFAULT_DECIMAL_SCALE;
      return `numeric(${p},${s})`;
    }
    case 'currency':
      return 'numeric(19,4)';
    case 'date':
      return 'date';
    case 'datetime':
      return 'timestamptz';
    case 'boolean':
      return 'boolean';
    case 'autonumber':
      return 'bigint';
    case 'relation':
      return 'uuid';
    case 'attachment':
      return 'jsonb';
    case 'formula':
      return pgType({ ...field, type: field.options.resultType ?? 'text' });
  }
}

/**
 * Which type changes are allowed, and how to convert the existing values.
 *
 * Anything not listed is refused rather than guessed at — a silent
 * `text -> integer` that nulls out half a column is exactly the kind of data
 * loss this whole layer exists to prevent.
 */
const CASTS: Partial<Record<FieldType, Partial<Record<FieldType, string>>>> = {
  text: {
    longText: '{col}',
    email: '{col}',
    url: '{col}',
    phone: '{col}',
    select: '{col}',
    // Only rows that actually look numeric survive; the rest fail loudly.
    integer: "CASE WHEN {col} ~ '^-?[0-9]+$' THEN {col}::bigint END",
    decimal: "CASE WHEN {col} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN {col}::numeric END",
    currency: "CASE WHEN {col} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN {col}::numeric END",
    date: '{col}::date',
    datetime: '{col}::timestamptz',
    boolean: '{col}::boolean',
  },
  longText: { text: '{col}' },
  email: { text: '{col}' },
  url: { text: '{col}' },
  phone: { text: '{col}' },
  select: { text: '{col}', longText: '{col}', multiSelect: 'ARRAY[{col}]' },
  integer: { text: '{col}::text', decimal: '{col}::numeric', currency: '{col}::numeric' },
  decimal: { text: '{col}::text', currency: '{col}::numeric', integer: 'round({col})::bigint' },
  currency: { text: '{col}::text', decimal: '{col}::numeric', integer: 'round({col})::bigint' },
  date: { text: '{col}::text', datetime: '{col}::timestamptz' },
  datetime: { text: '{col}::text', date: '{col}::date' },
  boolean: { text: '{col}::text' },
  autonumber: { text: '{col}::text', integer: '{col}' },
};

export interface CastPlan {
  /** SQL expression that converts the old column to the new type. */
  expression: string;
  /** True when the conversion can null out values that do not convert. */
  lossy: boolean;
}

const LOSSY = new Set(['text->integer', 'text->decimal', 'text->currency',
  'decimal->integer', 'currency->integer', 'datetime->date']);

export function castFor(from: FieldType, to: FieldType, column: string): CastPlan | null {
  if (from === to) return { expression: quoteIdent(column), lossy: false };
  const template = CASTS[from]?.[to];
  if (!template) return null;
  return {
    expression: template.replaceAll('{col}', quoteIdent(column)),
    lossy: LOSSY.has(`${from}->${to}`),
  };
}

/**
 * The CHECK predicate for a field, or null when the type needs none.
 * Written against `column` so it can be reused for both new and temp columns.
 */
export function checkPredicate(field: FieldDef, column: string): string | null {
  const col = quoteIdent(column);
  switch (field.type) {
    case 'select': {
      const choices = field.options.choices ?? [];
      if (choices.length === 0) return null;
      return `${col} IS NULL OR ${col} IN (${choices.map(quoteLiteral).join(', ')})`;
    }
    case 'multiSelect': {
      const choices = field.options.choices ?? [];
      if (choices.length === 0) return null;
      const set = `ARRAY[${choices.map(quoteLiteral).join(', ')}]::text[]`;
      return `${col} IS NULL OR ${col} <@ ${set}`;
    }
    case 'email':
      return `${col} IS NULL OR ${col} ~ '^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$'`;
    case 'url':
      return `${col} IS NULL OR ${col} ~* '^https?://'`;
    default:
      return null;
  }
}
