/**
 * Reading and writing the catalog. Nothing here generates DDL — it moves rows
 * between Postgres and the `AppDef` / `TableDef` / `FieldDef` shapes the rest
 * of the codebase works in.
 */

import type { Queryable } from '../db/pool.ts';
import { CATALOG_SCHEMA } from './bootstrap.ts';
import type { AppDef, FieldDef, FieldOptions, FieldType, TableDef } from './types.ts';

interface AppRow {
  id: string;
  label: string;
  schema_name: string;
}

interface TableRow {
  id: string;
  app_id: string;
  label: string;
  physical_name: string;
}

interface FieldRow {
  id: string;
  table_id: string;
  label: string;
  physical_name: string;
  type: string;
  required: boolean;
  is_unique: boolean;
  default_value: string | null;
  options: FieldOptions;
}

function toApp(row: AppRow): AppDef {
  return { id: row.id, label: row.label, schemaName: row.schema_name };
}

function toField(row: FieldRow): FieldDef {
  return {
    id: row.id,
    label: row.label,
    physicalName: row.physical_name,
    type: row.type as FieldType,
    required: row.required,
    unique: row.is_unique,
    defaultValue: row.default_value,
    options: row.options ?? {},
  };
}

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

export async function listApps(db: Queryable): Promise<AppDef[]> {
  const { rows } = await db.query<AppRow>(
    `SELECT id, label, schema_name FROM ${CATALOG_SCHEMA}.apps ORDER BY created_at`,
  );
  return rows.map(toApp);
}

export async function findApp(db: Queryable, id: string): Promise<AppDef | null> {
  const { rows } = await db.query<AppRow>(
    `SELECT id, label, schema_name FROM ${CATALOG_SCHEMA}.apps WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  return row === undefined ? null : toApp(row);
}

export async function takenSchemaNames(db: Queryable): Promise<string[]> {
  const { rows } = await db.query<{ schema_name: string }>(
    `SELECT schema_name FROM ${CATALOG_SCHEMA}.apps`,
  );
  return rows.map((r) => r.schema_name);
}

export async function insertApp(
  db: Queryable,
  app: { label: string; schemaName: string },
): Promise<AppDef> {
  const { rows } = await db.query<AppRow>(
    `INSERT INTO ${CATALOG_SCHEMA}.apps (label, schema_name) VALUES ($1, $2)
     RETURNING id, label, schema_name`,
    [app.label, app.schemaName],
  );
  return toApp(rows[0]!);
}

export async function updateAppLabel(db: Queryable, id: string, label: string): Promise<void> {
  await db.query(`UPDATE ${CATALOG_SCHEMA}.apps SET label = $2 WHERE id = $1`, [id, label]);
}

export async function deleteApp(db: Queryable, id: string): Promise<void> {
  await db.query(`DELETE FROM ${CATALOG_SCHEMA}.apps WHERE id = $1`, [id]);
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/**
 * Loads every table in an app with its fields attached, in one round trip each.
 *
 * Callers almost always need the whole app: relation fields have to resolve
 * their targets, and the DDL generator refuses to emit a foreign key it cannot
 * resolve. Fetching tables one at a time would make that a lazy-loading puzzle
 * for no benefit at this size.
 */
export async function listTables(db: Queryable, appId: string): Promise<TableDef[]> {
  const { rows: tableRows } = await db.query<TableRow>(
    `SELECT id, app_id, label, physical_name FROM ${CATALOG_SCHEMA}.tables
      WHERE app_id = $1 ORDER BY position, created_at`,
    [appId],
  );
  if (tableRows.length === 0) return [];

  const { rows: fieldRows } = await db.query<FieldRow>(
    `SELECT f.id, f.table_id, f.label, f.physical_name, f.type, f.required, f.is_unique,
            f.default_value, f.options
       FROM ${CATALOG_SCHEMA}.fields f
       JOIN ${CATALOG_SCHEMA}.tables t ON t.id = f.table_id
      WHERE t.app_id = $1
      ORDER BY f.position, f.created_at`,
    [appId],
  );

  const byTable = new Map<string, FieldDef[]>();
  for (const row of fieldRows) {
    const list = byTable.get(row.table_id) ?? [];
    list.push(toField(row));
    byTable.set(row.table_id, list);
  }

  return tableRows.map((t) => ({
    id: t.id,
    appId: t.app_id,
    label: t.label,
    physicalName: t.physical_name,
    fields: byTable.get(t.id) ?? [],
  }));
}

export async function findTable(db: Queryable, tableId: string): Promise<TableDef | null> {
  const { rows } = await db.query<TableRow>(
    `SELECT id, app_id, label, physical_name FROM ${CATALOG_SCHEMA}.tables WHERE id = $1`,
    [tableId],
  );
  const row = rows[0];
  if (row === undefined) return null;

  const all = await listTables(db, row.app_id);
  return all.find((t) => t.id === tableId) ?? null;
}

export async function insertTable(
  db: Queryable,
  table: { appId: string; label: string; physicalName: string },
): Promise<TableRow> {
  const { rows } = await db.query<TableRow>(
    `INSERT INTO ${CATALOG_SCHEMA}.tables (app_id, label, physical_name, position)
     VALUES ($1, $2, $3, (SELECT coalesce(max(position), -1) + 1 FROM ${CATALOG_SCHEMA}.tables WHERE app_id = $1))
     RETURNING id, app_id, label, physical_name`,
    [table.appId, table.label, table.physicalName],
  );
  return rows[0]!;
}

export async function renameTableRow(
  db: Queryable,
  tableId: string,
  label: string,
  physicalName: string,
): Promise<void> {
  await db.query(
    `UPDATE ${CATALOG_SCHEMA}.tables SET label = $2, physical_name = $3 WHERE id = $1`,
    [tableId, label, physicalName],
  );
}

export async function deleteTable(db: Queryable, tableId: string): Promise<void> {
  await db.query(`DELETE FROM ${CATALOG_SCHEMA}.tables WHERE id = $1`, [tableId]);
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

export async function insertField(
  db: Queryable,
  tableId: string,
  field: Omit<FieldDef, 'id'>,
): Promise<FieldDef> {
  const { rows } = await db.query<FieldRow>(
    `INSERT INTO ${CATALOG_SCHEMA}.fields
       (table_id, label, physical_name, type, required, is_unique, default_value, options, position)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
       (SELECT coalesce(max(position), -1) + 1 FROM ${CATALOG_SCHEMA}.fields WHERE table_id = $1))
     RETURNING id, table_id, label, physical_name, type, required, is_unique, default_value, options`,
    [
      tableId,
      field.label,
      field.physicalName,
      field.type,
      field.required,
      field.unique,
      field.defaultValue,
      JSON.stringify(field.options),
    ],
  );
  return toField(rows[0]!);
}

export async function updateField(db: Queryable, field: FieldDef): Promise<void> {
  await db.query(
    `UPDATE ${CATALOG_SCHEMA}.fields
        SET label = $2, physical_name = $3, type = $4, required = $5,
            is_unique = $6, default_value = $7, options = $8
      WHERE id = $1`,
    [
      field.id,
      field.label,
      field.physicalName,
      field.type,
      field.required,
      field.unique,
      field.defaultValue,
      JSON.stringify(field.options),
    ],
  );
}

export async function deleteField(db: Queryable, fieldId: string): Promise<void> {
  await db.query(`DELETE FROM ${CATALOG_SCHEMA}.fields WHERE id = $1`, [fieldId]);
}

/** Any field in the app pointing at `tableId`. Used to refuse a drop that would orphan a relation. */
export async function relationsTo(db: Queryable, tableId: string): Promise<FieldDef[]> {
  const { rows } = await db.query<FieldRow>(
    `SELECT id, table_id, label, physical_name, type, required, is_unique, default_value, options
       FROM ${CATALOG_SCHEMA}.fields
      WHERE type = 'relation' AND options ->> 'relatedTableId' = $1`,
    [tableId],
  );
  return rows.map(toField);
}
