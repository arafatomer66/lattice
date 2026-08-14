/**
 * Identifier handling. Everything that ends up inside generated SQL passes
 * through here, so this file is the whole trust boundary for DDL injection.
 *
 * Two separate jobs, deliberately kept apart:
 *   - `allocateName` turns a human label into a physical name. Runs once, when
 *     a table or field is created.
 *   - `quoteIdent` renders a physical name into SQL. Runs on every statement,
 *     and re-validates rather than trusting that allocation happened.
 */

/** Postgres truncates identifiers at NAMEDATALEN-1 bytes. */
export const MAX_IDENT_LENGTH = 63;

/** The shape every physical name must have before it is allowed into SQL. */
const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/;

/**
 * Reserved words Postgres will not accept as an unquoted identifier. We always
 * quote, so these are technically safe — but an unquoted `select` column makes
 * every hand-written query and BI tool miserable, so we rename around them.
 */
const RESERVED = new Set([
  'all', 'analyse', 'analyze', 'and', 'any', 'array', 'as', 'asc',
  'asymmetric', 'authorization', 'binary', 'both', 'case', 'cast', 'check',
  'collate', 'collation', 'column', 'concurrently', 'constraint', 'create',
  'cross', 'current_catalog', 'current_date', 'current_role', 'current_schema',
  'current_time', 'current_timestamp', 'current_user', 'default', 'deferrable',
  'desc', 'distinct', 'do', 'else', 'end', 'except', 'false', 'fetch', 'for',
  'foreign', 'freeze', 'from', 'full', 'grant', 'group', 'having', 'ilike',
  'in', 'initially', 'inner', 'intersect', 'into', 'is', 'isnull', 'join',
  'lateral', 'leading', 'left', 'like', 'limit', 'localtime', 'localtimestamp',
  'natural', 'not', 'notnull', 'null', 'offset', 'on', 'only', 'or', 'order',
  'outer', 'overlaps', 'placing', 'primary', 'references', 'returning',
  'right', 'select', 'session_user', 'similar', 'some', 'symmetric', 'table',
  'tablesample', 'then', 'to', 'trailing', 'true', 'union', 'unique', 'user',
  'using', 'variadic', 'verbose', 'when', 'where', 'window', 'with',
]);

export function isReserved(name: string): boolean {
  return RESERVED.has(name.toLowerCase());
}

/** Strip accents so "Prix Unité" becomes "prix_unite" rather than "prix_unit". */
function deaccent(input: string): string {
  return input.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Turn a human label into a candidate physical name. Never returns something
 * that fails SAFE_IDENT, and never returns a name starting with `_` — that
 * prefix is reserved for system columns.
 */
export function slugify(label: string): string {
  const base = deaccent(label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  // Empty (label was all punctuation) or leading digit — both illegal.
  const prefixed = base === '' || /^[0-9]/.test(base) ? `f_${base}` : base;
  return prefixed.slice(0, MAX_IDENT_LENGTH).replace(/_+$/, '') || 'field';
}

/**
 * Allocate a physical name that is safe, unreserved, and unique within `taken`.
 * Collisions get a numeric suffix; the base is truncated so the suffixed name
 * still fits inside MAX_IDENT_LENGTH.
 */
export function allocateName(label: string, taken: Iterable<string> = []): string {
  const used = new Set(Array.from(taken, (n) => n.toLowerCase()));
  let base = slugify(label);

  if (isReserved(base)) base = `${base}_f`.slice(0, MAX_IDENT_LENGTH);
  if (!used.has(base)) return base;

  for (let n = 2; n < 10_000; n++) {
    const suffix = `_${n}`;
    const trimmed = base.slice(0, MAX_IDENT_LENGTH - suffix.length).replace(/_+$/, '');
    const candidate = `${trimmed}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }

  throw new Error(`Could not allocate a physical name for label "${label}"`);
}

/**
 * Render a physical name as a quoted SQL identifier.
 *
 * Rejects rather than escapes: a name that does not match SAFE_IDENT never
 * came out of `allocateName`, which means something upstream is passing raw
 * user input, and that is a bug worth failing loudly on.
 */
export function quoteIdent(name: string): string {
  if (!SAFE_IDENT.test(name)) {
    throw new Error(`Unsafe SQL identifier: ${JSON.stringify(name)}`);
  }
  if (name.length > MAX_IDENT_LENGTH) {
    throw new Error(`SQL identifier exceeds ${MAX_IDENT_LENGTH} bytes: ${name}`);
  }
  return `"${name}"`;
}

/** `schema.table`, both halves validated. */
export function qualify(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

/**
 * Render a string as a SQL literal. DDL cannot take bind parameters, so
 * defaults and CHECK values have to be inlined — this is the only safe way.
 */
export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Name for the scratch column used during a type change. Kept deterministic so
 * a failed migration can be spotted and cleaned up by name.
 */
export function tempColumnName(name: string): string {
  const suffix = '__lattice_tmp';
  return `${name.slice(0, MAX_IDENT_LENGTH - suffix.length)}${suffix}`;
}
