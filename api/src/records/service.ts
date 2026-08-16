/**
 * CRUD over generated tables.
 *
 * The interesting part is the error translation at the bottom. Postgres is the
 * thing actually enforcing uniqueness, choices and relations — the app cannot
 * check those without a race — so its constraint violations are caught and
 * turned back into messages that name the field the user was editing.
 */

import { getDb, withTransaction, type Queryable } from '../db/pool.ts';
import { BadRequestError, ConflictError, NotFoundError } from '../errors.ts';
import type { AppDef, FieldDef, TableDef } from '../metadata/types.ts';
import * as store from '../metadata/store.ts';
import {
  buildCount,
  buildGet,
  buildInsert,
  buildList,
  buildRestore,
  buildSoftDelete,
  buildUpdate,
  clampLimit,
  type ListQuery,
} from './query.ts';
import { coerceRecord, ValidationError } from './values.ts';
import { computeFormulas } from '../formula/dependencies.ts';
import {
  assertAllowed,
  resolve as resolvePermissions,
  unwritableKeys,
  visibleTable,
  writableTable,
} from '../permissions/service.ts';
import { ADMIN, type Principal } from '../permissions/types.ts';
import { FormulaError, type FormulaValue } from '../formula/ast.ts';

/**
 * Formula fields are plain columns written on save, so every write has to
 * recompute them — against the row as it will be, not as it was.
 *
 * `existing` is null on create. On update it is the current row, because a
 * formula reading a field the caller did not touch still needs its value.
 */
function withFormulas(
  table: TableDef,
  supplied: ReadonlyMap<string, unknown>,
  existing: Row | null,
): Map<string, unknown> {
  const values = new Map(supplied);
  if (!table.fields.some((f) => f.type === 'formula')) return values;

  const context = new Map<string, FormulaValue>();
  for (const field of table.fields) {
    const value = supplied.has(field.physicalName)
      ? supplied.get(field.physicalName)
      : (existing?.[field.physicalName] ?? null);
    context.set(field.physicalName, value as FormulaValue);
  }

  for (const [name, value] of computeFormulas(table.fields, context)) {
    values.set(name, value);
  }
  return values;
}

export interface RecordView {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
  readonly createdBy: string | null;
  readonly updatedBy: string | null;
  readonly fields: Record<string, unknown>;
}

export interface ListResult {
  readonly records: readonly RecordView[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

type Row = Record<string, unknown>;

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toView(table: TableDef, row: Row): RecordView {
  const fields: Record<string, unknown> = {};
  for (const field of table.fields) {
    const value = row[field.physicalName];
    fields[field.physicalName] =
      value instanceof Date ? value.toISOString() : (value ?? null);
  }

  return {
    id: String(row['_id']),
    createdAt: iso(row['_created_at']),
    updatedAt: iso(row['_updated_at']),
    deletedAt: row['_deleted_at'] == null ? null : iso(row['_deleted_at']),
    createdBy: (row['_created_by'] as string | null) ?? null,
    updatedBy: (row['_updated_by'] as string | null) ?? null,
    fields,
  };
}

/** Resolve the app and table together, so a table id from another app cannot be used. */
export async function resolveTable(
  db: Queryable,
  appId: string,
  tableId: string,
): Promise<{ app: AppDef; table: TableDef }> {
  const app = await store.findApp(db, appId);
  if (app === null) throw new NotFoundError('App');

  const tables = await store.listTables(db, appId);
  const table = tables.find((t) => t.id === tableId);
  if (table === undefined) throw new NotFoundError('Table');

  return { app, table };
}

/**
 * Everything a request needs before it can touch rows: the app, the full table,
 * what this principal may do, and the two projections of the table that make
 * enforcement automatic downstream.
 */
async function context(
  db: Queryable,
  principal: Principal,
  appId: string,
  tableId: string,
  action: 'create' | 'read' | 'update' | 'delete',
) {
  const { app, table } = await resolveTable(db, appId, tableId);
  const permissions = await resolvePermissions(db, principal, appId, tableId);
  assertAllowed(permissions, action, table);

  return {
    app,
    table,
    permissions,
    visible: visibleTable(table, permissions),
    writable: writableTable(table, permissions),
    scope: permissions.table.rowFilter,
  };
}

/** Reject an attempt to write a field this principal may only read, by name. */
function assertWritable(
  table: TableDef,
  permissions: Awaited<ReturnType<typeof resolvePermissions>>,
  payload: Record<string, unknown>,
): void {
  const blocked = unwritableKeys(table, permissions, payload);
  if (blocked.length > 0) {
    throw new ValidationError(blocked.map((field) => ({ field, message: 'is read-only for your role' })));
  }
}

export async function listRecords(
  db: Queryable,
  principal: Principal,
  appId: string,
  tableId: string,
  query: ListQuery,
): Promise<ListResult> {
  const { app, visible, scope } = await context(db, principal, appId, tableId, 'read');

  // The role's row filter is merged into the caller's, not applied instead of
  // it, so narrowing a view can never widen what the role can see.
  const scoped: ListQuery = { ...query, filters: [...scope, ...(query.filters ?? [])] };

  const list = buildList(app.schemaName, visible, scoped);
  const count = buildCount(app.schemaName, visible, scoped);

  const [rows, totals] = await Promise.all([
    db.query<Row>(list.text, list.values),
    db.query<{ total: number }>(count.text, count.values),
  ]);

  return {
    records: rows.rows.map((r) => toView(visible, r)),
    total: Number(totals.rows[0]?.total ?? 0),
    limit: clampLimit(query.limit),
    offset: Math.max(Math.trunc(query.offset ?? 0), 0),
  };
}

export async function getRecord(
  db: Queryable,
  principal: Principal,
  appId: string,
  tableId: string,
  id: string,
): Promise<RecordView> {
  const { app, visible, scope } = await context(db, principal, appId, tableId, 'read');
  const query = buildGet(app.schemaName, visible, id, scope);

  const { rows } = await db.query<Row>(query.text, query.values);
  const row = rows[0];
  if (row === undefined) throw new NotFoundError('Record');
  return toView(visible, row);
}

export async function createRecord(
  principal: Principal,
  appId: string,
  tableId: string,
  payload: Record<string, unknown>,
  actor: string | null,
): Promise<RecordView> {
  return withTransaction(async (tx) => {
    const { app, table, permissions, visible, writable } =
      await context(tx, principal, appId, tableId, 'create');

    assertWritable(table, permissions, payload);
    const { values } = coerceRecord(writable.fields, payload, { partial: false });

    // Formulas run over the whole table, not the writable projection — a
    // computed column is the app's to write regardless of the role.
    const query = buildInsert(app.schemaName, visible, withFormulas(table, values, null), actor);

    const { rows } = await translate(table, () => tx.query<Row>(query.text, query.values));
    return toView(visible, rows[0]!);
  });
}

export async function updateRecord(
  principal: Principal,
  appId: string,
  tableId: string,
  id: string,
  payload: Record<string, unknown>,
  actor: string | null,
): Promise<RecordView> {
  return withTransaction(async (tx) => {
    const { app, table, permissions, visible, writable, scope } =
      await context(tx, principal, appId, tableId, 'update');

    assertWritable(table, permissions, payload);
    const { values } = coerceRecord(writable.fields, payload, { partial: true });

    if (values.size === 0) {
      // Nothing to write, but the caller still expects the current record back.
      return getRecord(tx, principal, appId, tableId, id);
    }

    // Formulas may read fields this update did not touch, so the current row is
    // needed before they can be recomputed.
    const hasFormulas = table.fields.some((f) => f.type === 'formula');
    let existing: Row | null = null;
    if (hasFormulas) {
      const current = buildGet(app.schemaName, table, id, scope);
      const { rows } = await tx.query<Row>(current.text, current.values);
      existing = rows[0] ?? null;
      if (existing === null) throw new NotFoundError('Record');
    }

    const query = buildUpdate(
      app.schemaName,
      visible,
      id,
      withFormulas(table, values, existing),
      actor,
      scope,
    );
    const { rows } = await translate(table, () => tx.query<Row>(query.text, query.values));

    const row = rows[0];
    if (row === undefined) throw new NotFoundError('Record');
    return toView(visible, row);
  });
}

export async function deleteRecord(
  principal: Principal,
  appId: string,
  tableId: string,
  id: string,
): Promise<void> {
  const { app, table, scope } = await context(getDb(), principal, appId, tableId, 'delete');
  const query = buildSoftDelete(app.schemaName, table, id, scope);

  const { rows } = await getDb().query(query.text, query.values);
  if (rows.length === 0) throw new NotFoundError('Record');
}

export async function restoreRecord(
  principal: Principal,
  appId: string,
  tableId: string,
  id: string,
): Promise<RecordView> {
  const { app, table, visible, scope } = await context(getDb(), principal, appId, tableId, 'update');
  const query = buildRestore(app.schemaName, visible, id, scope);

  const { rows } = await translate(table, () => getDb().query<Row>(query.text, query.values));
  const row = rows[0];
  if (row === undefined) throw new NotFoundError('Record');
  return toView(visible, row);
}

// ---------------------------------------------------------------------------
// Turning Postgres constraint violations back into field-level messages
// ---------------------------------------------------------------------------

interface PgError {
  code?: string;
  constraint?: string;
  column?: string;
  detail?: string;
}

function fieldForConstraint(table: TableDef, constraint: string | undefined): FieldDef | undefined {
  if (constraint === undefined) return undefined;
  // Constraint names are `<kind>_<table>_<column>` by construction, so the
  // longest field name the constraint ends with is the field it belongs to.
  return table.fields
    .filter((f) => constraint.endsWith(`_${f.physicalName}`))
    .sort((a, b) => b.physicalName.length - a.physicalName.length)[0];
}

async function translate<T>(table: TableDef, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const pgError = error as PgError;
    const field = fieldForConstraint(table, pgError.constraint);
    const name = field?.label ?? pgError.column ?? 'A field';

    switch (pgError.code) {
      case '23505':
        throw new ConflictError(`${name} must be unique, and that value is already used.`);
      case '23514':
        throw new ValidationError([
          {
            field: field?.physicalName ?? 'record',
            message: 'has a value that is not allowed',
          },
        ]);
      case '23503':
        throw new BadRequestError(`${name} points at a record that does not exist.`);
      case '23502':
        throw new ValidationError([
          { field: field?.physicalName ?? pgError.column ?? 'record', message: 'is required' },
        ]);
      case '22P02':
      case '22003':
        throw new BadRequestError(`${name} has a value of the wrong type.`);
      default:
        throw error;
    }
  }
}
