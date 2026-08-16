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

export async function listRecords(
  db: Queryable,
  appId: string,
  tableId: string,
  query: ListQuery,
): Promise<ListResult> {
  const { app, table } = await resolveTable(db, appId, tableId);

  const list = buildList(app.schemaName, table, query);
  const count = buildCount(app.schemaName, table, query);

  const [rows, totals] = await Promise.all([
    db.query<Row>(list.text, list.values),
    db.query<{ total: number }>(count.text, count.values),
  ]);

  return {
    records: rows.rows.map((r) => toView(table, r)),
    total: Number(totals.rows[0]?.total ?? 0),
    limit: clampLimit(query.limit),
    offset: Math.max(Math.trunc(query.offset ?? 0), 0),
  };
}

export async function getRecord(
  db: Queryable,
  appId: string,
  tableId: string,
  id: string,
): Promise<RecordView> {
  const { app, table } = await resolveTable(db, appId, tableId);
  const query = buildGet(app.schemaName, table, id);

  const { rows } = await db.query<Row>(query.text, query.values);
  const row = rows[0];
  if (row === undefined) throw new NotFoundError('Record');
  return toView(table, row);
}

export async function createRecord(
  appId: string,
  tableId: string,
  payload: Record<string, unknown>,
  actor: string | null,
): Promise<RecordView> {
  return withTransaction(async (tx) => {
    const { app, table } = await resolveTable(tx, appId, tableId);
    const { values } = coerceRecord(table.fields, payload, { partial: false });
    const query = buildInsert(app.schemaName, table, values, actor);

    const { rows } = await translate(table, () => tx.query<Row>(query.text, query.values));
    return toView(table, rows[0]!);
  });
}

export async function updateRecord(
  appId: string,
  tableId: string,
  id: string,
  payload: Record<string, unknown>,
  actor: string | null,
): Promise<RecordView> {
  return withTransaction(async (tx) => {
    const { app, table } = await resolveTable(tx, appId, tableId);
    const { values } = coerceRecord(table.fields, payload, { partial: true });

    if (values.size === 0) {
      // Nothing to write, but the caller still expects the current record back.
      return getRecord(tx, appId, tableId, id);
    }

    const query = buildUpdate(app.schemaName, table, id, values, actor);
    const { rows } = await translate(table, () => tx.query<Row>(query.text, query.values));

    const row = rows[0];
    if (row === undefined) throw new NotFoundError('Record');
    return toView(table, row);
  });
}

export async function deleteRecord(appId: string, tableId: string, id: string): Promise<void> {
  const { app, table } = await resolveTable(getDb(), appId, tableId);
  const query = buildSoftDelete(app.schemaName, table, id);

  const { rows } = await getDb().query(query.text, query.values);
  if (rows.length === 0) throw new NotFoundError('Record');
}

export async function restoreRecord(
  appId: string,
  tableId: string,
  id: string,
): Promise<RecordView> {
  const { app, table } = await resolveTable(getDb(), appId, tableId);
  const query = buildRestore(app.schemaName, table, id);

  const { rows } = await translate(table, () => getDb().query<Row>(query.text, query.values));
  const row = rows[0];
  if (row === undefined) throw new NotFoundError('Record');
  return toView(table, row);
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
