/**
 * The query builder for generated tables.
 *
 * Identifiers come from metadata and go through `quoteIdent`; values are always
 * bind parameters and never interpolated. Those two rules together are what
 * make it safe to let a user's saved filter reach Postgres at all.
 */

import type { FieldDef, TableDef } from '../metadata/types.ts';
import { SYSTEM_COLUMNS } from '../metadata/types.ts';
import { qualify, quoteIdent } from '../ddl/identifiers.ts';
import { coerceValue, ValidationError } from './values.ts';

export const FILTER_OPS = [
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte',
  'contains', 'startsWith', 'endsWith',
  'in', 'notIn', 'isEmpty', 'isNotEmpty',
] as const;

export type FilterOp = (typeof FILTER_OPS)[number];

export interface Filter {
  readonly field: string;
  readonly op: FilterOp;
  readonly value?: unknown;
}

export interface Sort {
  readonly field: string;
  readonly direction: 'asc' | 'desc';
}

export interface ListQuery {
  readonly filters?: readonly Filter[];
  readonly sort?: readonly Sort[];
  readonly limit?: number;
  readonly offset?: number;
  /** Free-text search across every text-shaped field. */
  readonly search?: string;
  /** Soft-deleted rows are hidden unless this is set. */
  readonly includeDeleted?: boolean;
}

export interface SqlQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

/** Sortable and filterable columns: the user's fields plus the system ones. */
const SORTABLE_SYSTEM: readonly string[] = ['_id', '_created_at', '_updated_at', '_deleted_at'];

const TEXTUAL = new Set(['text', 'longText', 'email', 'url', 'phone', 'select']);

class Params {
  readonly values: unknown[] = [];
  next(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

function fieldByName(table: TableDef, name: string): FieldDef | undefined {
  return table.fields.find((f) => f.physicalName === name);
}

function assertFilterable(table: TableDef, name: string): FieldDef | null {
  if (SORTABLE_SYSTEM.includes(name)) return null;
  const field = fieldByName(table, name);
  if (field === undefined) {
    throw new ValidationError([{ field: name, message: 'is not a field on this table' }]);
  }
  return field;
}

/** Escape the wildcards Postgres' LIKE gives meaning to, so a literal % stays literal. */
function likeEscape(value: string): string {
  return value.replace(/([\\%_])/g, '\\$1');
}

/**
 * The type a field behaves as when it is being compared.
 *
 * Formula and autonumber are read-only to a writer, but they are ordinary
 * columns to a reader — filtering a computed total against a number has to work,
 * and coercing through the write-side rules would refuse it as read-only.
 */
function comparableField(field: FieldDef): FieldDef {
  if (field.type === 'formula') {
    return { ...field, type: field.options.resultType ?? 'text', required: false };
  }
  if (field.type === 'autonumber') return { ...field, type: 'integer', required: false };
  return { ...field, required: false };
}

function filterValue(field: FieldDef | null, op: FilterOp, raw: unknown): unknown {
  // System columns and comparison against them are passed through as given;
  // Postgres will reject a malformed timestamp with a clear enough message.
  if (field === null) return raw;
  if (raw === null) return null;
  // Substring matching is a text operation whatever the underlying type is.
  if (op === 'contains' || op === 'startsWith' || op === 'endsWith') return String(raw);
  return coerceValue(comparableField(field), raw);
}

function renderFilter(table: TableDef, filter: Filter, params: Params): string {
  const field = assertFilterable(table, filter.field);
  const col = quoteIdent(filter.field);

  switch (filter.op) {
    case 'isEmpty':
      return `${col} IS NULL`;
    case 'isNotEmpty':
      return `${col} IS NOT NULL`;

    case 'eq': {
      const value = filterValue(field, 'eq', filter.value);
      return value === null ? `${col} IS NULL` : `${col} = ${params.next(value)}`;
    }
    case 'neq': {
      const value = filterValue(field, 'neq', filter.value);
      return `${col} IS DISTINCT FROM ${params.next(value)}`;
    }

    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const sql = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[filter.op];
      return `${col} ${sql} ${params.next(filterValue(field, filter.op, filter.value))}`;
    }

    case 'contains':
    case 'startsWith':
    case 'endsWith': {
      // multiSelect is an array, so "contains" means membership, not substring.
      if (field?.type === 'multiSelect') {
        if (filter.op !== 'contains') {
          throw new ValidationError([
            { field: filter.field, message: `does not support ${filter.op}` },
          ]);
        }
        return `${col} @> ARRAY[${params.next(String(filter.value))}]::text[]`;
      }
      const escaped = likeEscape(String(filterValue(field, filter.op, filter.value)));
      const pattern =
        filter.op === 'contains' ? `%${escaped}%`
        : filter.op === 'startsWith' ? `${escaped}%`
        : `%${escaped}`;
      return `${col}::text ILIKE ${params.next(pattern)} ESCAPE '\\'`;
    }

    case 'in':
    case 'notIn': {
      if (!Array.isArray(filter.value)) {
        throw new ValidationError([{ field: filter.field, message: 'needs a list of values' }]);
      }
      if (filter.value.length === 0) {
        // `= ANY('{}')` is always false, which is right for `in` and wrong for
        // `notIn` — spell both out rather than relying on that asymmetry.
        return filter.op === 'in' ? 'false' : 'true';
      }
      const values = filter.value.map((v) => filterValue(field, 'eq', v));
      const placeholder = params.next(values);
      return filter.op === 'in'
        ? `${col} = ANY(${placeholder})`
        : `(${col} IS NULL OR NOT (${col} = ANY(${placeholder})))`;
    }
  }
}

function renderSearch(table: TableDef, term: string, params: Params): string | null {
  const searchable = table.fields.filter((f) => TEXTUAL.has(f.type));
  if (searchable.length === 0) return null;

  const placeholder = params.next(`%${likeEscape(term)}%`);
  const clauses = searchable.map(
    (f) => `${quoteIdent(f.physicalName)} ILIKE ${placeholder} ESCAPE '\\'`,
  );
  return `(${clauses.join(' OR ')})`;
}

function whereClause(table: TableDef, query: ListQuery, params: Params): string {
  const clauses: string[] = [];

  if (query.includeDeleted !== true) clauses.push(`${quoteIdent('_deleted_at')} IS NULL`);
  for (const filter of query.filters ?? []) clauses.push(renderFilter(table, filter, params));

  if (query.search !== undefined && query.search.trim() !== '') {
    const search = renderSearch(table, query.search.trim(), params);
    if (search !== null) clauses.push(search);
    else clauses.push('false');
  }

  return clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
}

function orderClause(table: TableDef, sort: readonly Sort[] | undefined): string {
  const entries = sort ?? [];
  if (entries.length === 0) return ` ORDER BY ${quoteIdent('_created_at')} DESC`;

  const rendered = entries.map((s) => {
    assertFilterable(table, s.field);
    const direction = s.direction === 'desc' ? 'DESC' : 'ASC';
    // NULLS LAST for both directions, so an empty cell never outranks a filled one.
    return `${quoteIdent(s.field)} ${direction} NULLS LAST`;
  });
  return ` ORDER BY ${rendered.join(', ')}`;
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
}

function selectedColumns(table: TableDef): string {
  return [...SYSTEM_COLUMNS, ...table.fields.map((f) => f.physicalName)]
    .map(quoteIdent)
    .join(', ');
}

export function buildList(schema: string, table: TableDef, query: ListQuery): SqlQuery {
  const params = new Params();
  const where = whereClause(table, query, params);
  const order = orderClause(table, query.sort);

  const limit = clampLimit(query.limit);
  const offset = Math.max(Math.trunc(query.offset ?? 0), 0);

  const text =
    `SELECT ${selectedColumns(table)} FROM ${qualify(schema, table.physicalName)}` +
    `${where}${order} LIMIT ${params.next(limit)} OFFSET ${params.next(offset)}`;

  return { text, values: params.values };
}

export function buildCount(schema: string, table: TableDef, query: ListQuery): SqlQuery {
  const params = new Params();
  const where = whereClause(table, query, params);
  return {
    text: `SELECT count(*)::bigint AS total FROM ${qualify(schema, table.physicalName)}${where}`,
    values: params.values,
  };
}

/**
 * Extra clauses a row-level permission filter contributes.
 *
 * The same filters that scope a list also scope a get, an update and a delete —
 * a row a role cannot see must also be a row it cannot change, and enforcing
 * that in the WHERE clause means there is no check to forget.
 */
function scopeClauses(table: TableDef, scope: readonly Filter[] | undefined, params: Params): string {
  const clauses = (scope ?? []).map((filter) => renderFilter(table, filter, params));
  return clauses.length === 0 ? '' : ` AND ${clauses.join(' AND ')}`;
}

export function buildGet(
  schema: string,
  table: TableDef,
  id: string,
  scope?: readonly Filter[],
): SqlQuery {
  const params = new Params();
  const idParam = params.next(id);
  return {
    text:
      `SELECT ${selectedColumns(table)} FROM ${qualify(schema, table.physicalName)} ` +
      `WHERE ${quoteIdent('_id')} = ${idParam}${scopeClauses(table, scope, params)}`,
    values: params.values,
  };
}

export function buildInsert(
  schema: string,
  table: TableDef,
  values: ReadonlyMap<string, unknown>,
  actor: string | null,
): SqlQuery {
  const params = new Params();
  const columns: string[] = [];
  const placeholders: string[] = [];

  for (const [name, value] of values) {
    columns.push(quoteIdent(name));
    placeholders.push(params.next(value));
  }

  columns.push(quoteIdent('_created_by'), quoteIdent('_updated_by'));
  const actorParam = params.next(actor);
  placeholders.push(actorParam, actorParam);

  const target = qualify(schema, table.physicalName);
  const text =
    `INSERT INTO ${target} (${columns.join(', ')}) VALUES (${placeholders.join(', ')}) ` +
    `RETURNING ${selectedColumns(table)}`;

  return { text, values: params.values };
}

export function buildUpdate(
  schema: string,
  table: TableDef,
  id: string,
  values: ReadonlyMap<string, unknown>,
  actor: string | null,
  scope?: readonly Filter[],
): SqlQuery {
  const params = new Params();
  const assignments = Array.from(values, ([name, value]) => `${quoteIdent(name)} = ${params.next(value)}`);

  assignments.push(`${quoteIdent('_updated_at')} = now()`);
  assignments.push(`${quoteIdent('_updated_by')} = ${params.next(actor)}`);

  const text =
    `UPDATE ${qualify(schema, table.physicalName)} SET ${assignments.join(', ')} ` +
    `WHERE ${quoteIdent('_id')} = ${params.next(id)} AND ${quoteIdent('_deleted_at')} IS NULL` +
    `${scopeClauses(table, scope, params)} ` +
    `RETURNING ${selectedColumns(table)}`;

  return { text, values: params.values };
}

/** Soft delete. The row stays, so the audit trail and any relation to it survive. */
export function buildSoftDelete(
  schema: string,
  table: TableDef,
  id: string,
  scope?: readonly Filter[],
): SqlQuery {
  const params = new Params();
  const idParam = params.next(id);
  return {
    text:
      `UPDATE ${qualify(schema, table.physicalName)} SET ${quoteIdent('_deleted_at')} = now() ` +
      `WHERE ${quoteIdent('_id')} = ${idParam} AND ${quoteIdent('_deleted_at')} IS NULL` +
      `${scopeClauses(table, scope, params)} ` +
      `RETURNING ${quoteIdent('_id')}`,
    values: params.values,
  };
}

export function buildRestore(
  schema: string,
  table: TableDef,
  id: string,
  scope?: readonly Filter[],
): SqlQuery {
  const params = new Params();
  const idParam = params.next(id);
  return {
    text:
      `UPDATE ${qualify(schema, table.physicalName)} SET ${quoteIdent('_deleted_at')} = NULL ` +
      `WHERE ${quoteIdent('_id')} = ${idParam} AND ${quoteIdent('_deleted_at')} IS NOT NULL` +
      `${scopeClauses(table, scope, params)} ` +
      `RETURNING ${selectedColumns(table)}`,
    values: params.values,
  };
}
