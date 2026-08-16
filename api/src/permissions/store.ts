/**
 * Reading and writing roles and their permissions.
 */

import type { Queryable } from '../db/pool.ts';
import { CATALOG_SCHEMA } from '../metadata/bootstrap.ts';
import type { Filter } from '../records/query.ts';
import type { FieldAccess, RoleDef, TablePermission } from './types.ts';

interface RoleRow {
  id: string;
  app_id: string;
  name: string;
}

const toRole = (row: RoleRow): RoleDef => ({ id: row.id, appId: row.app_id, name: row.name });

export async function listRoles(db: Queryable, appId: string): Promise<RoleDef[]> {
  const { rows } = await db.query<RoleRow>(
    `SELECT id, app_id, name FROM ${CATALOG_SCHEMA}.roles WHERE app_id = $1 ORDER BY name`,
    [appId],
  );
  return rows.map(toRole);
}

export async function findRole(db: Queryable, roleId: string): Promise<RoleDef | null> {
  const { rows } = await db.query<RoleRow>(
    `SELECT id, app_id, name FROM ${CATALOG_SCHEMA}.roles WHERE id = $1`,
    [roleId],
  );
  const row = rows[0];
  return row === undefined ? null : toRole(row);
}

export async function insertRole(db: Queryable, appId: string, name: string): Promise<RoleDef> {
  const { rows } = await db.query<RoleRow>(
    `INSERT INTO ${CATALOG_SCHEMA}.roles (app_id, name) VALUES ($1, $2) RETURNING id, app_id, name`,
    [appId, name],
  );
  return toRole(rows[0]!);
}

export async function deleteRole(db: Queryable, roleId: string): Promise<void> {
  await db.query(`DELETE FROM ${CATALOG_SCHEMA}.roles WHERE id = $1`, [roleId]);
}

// ---------------------------------------------------------------------------
// Table permissions
// ---------------------------------------------------------------------------

interface TablePermissionRow {
  table_id: string;
  can_create: boolean;
  can_read: boolean;
  can_update: boolean;
  can_delete: boolean;
  row_filter: Filter[];
}

function toTablePermission(row: TablePermissionRow): TablePermission {
  return {
    tableId: row.table_id,
    canCreate: row.can_create,
    canRead: row.can_read,
    canUpdate: row.can_update,
    canDelete: row.can_delete,
    rowFilter: row.row_filter ?? [],
  };
}

export async function listTablePermissions(
  db: Queryable,
  roleId: string,
): Promise<TablePermission[]> {
  const { rows } = await db.query<TablePermissionRow>(
    `SELECT table_id, can_create, can_read, can_update, can_delete, row_filter
       FROM ${CATALOG_SCHEMA}.table_permissions WHERE role_id = $1`,
    [roleId],
  );
  return rows.map(toTablePermission);
}

export async function findTablePermission(
  db: Queryable,
  roleId: string,
  tableId: string,
): Promise<TablePermission | null> {
  const { rows } = await db.query<TablePermissionRow>(
    `SELECT table_id, can_create, can_read, can_update, can_delete, row_filter
       FROM ${CATALOG_SCHEMA}.table_permissions WHERE role_id = $1 AND table_id = $2`,
    [roleId, tableId],
  );
  const row = rows[0];
  return row === undefined ? null : toTablePermission(row);
}

export async function upsertTablePermission(
  db: Queryable,
  roleId: string,
  permission: TablePermission,
): Promise<TablePermission> {
  const { rows } = await db.query<TablePermissionRow>(
    `INSERT INTO ${CATALOG_SCHEMA}.table_permissions
       (role_id, table_id, can_create, can_read, can_update, can_delete, row_filter)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (role_id, table_id) DO UPDATE SET
       can_create = EXCLUDED.can_create,
       can_read   = EXCLUDED.can_read,
       can_update = EXCLUDED.can_update,
       can_delete = EXCLUDED.can_delete,
       row_filter = EXCLUDED.row_filter
     RETURNING table_id, can_create, can_read, can_update, can_delete, row_filter`,
    [
      roleId,
      permission.tableId,
      permission.canCreate,
      permission.canRead,
      permission.canUpdate,
      permission.canDelete,
      JSON.stringify(permission.rowFilter),
    ],
  );
  return toTablePermission(rows[0]!);
}

// ---------------------------------------------------------------------------
// Field permissions
// ---------------------------------------------------------------------------

interface FieldPermissionRow {
  field_id: string;
  physical_name: string;
  access: FieldAccess;
}

/** Keyed by physical name, which is what the record layer works in. */
export async function fieldAccessFor(
  db: Queryable,
  roleId: string,
  tableId: string,
): Promise<Map<string, FieldAccess>> {
  const { rows } = await db.query<FieldPermissionRow>(
    `SELECT p.field_id, f.physical_name, p.access
       FROM ${CATALOG_SCHEMA}.field_permissions p
       JOIN ${CATALOG_SCHEMA}.fields f ON f.id = p.field_id
      WHERE p.role_id = $1 AND f.table_id = $2`,
    [roleId, tableId],
  );
  return new Map(rows.map((r) => [r.physical_name, r.access]));
}

export async function setFieldAccess(
  db: Queryable,
  roleId: string,
  fieldId: string,
  access: FieldAccess,
): Promise<void> {
  await db.query(
    `INSERT INTO ${CATALOG_SCHEMA}.field_permissions (role_id, field_id, access)
     VALUES ($1, $2, $3)
     ON CONFLICT (role_id, field_id) DO UPDATE SET access = EXCLUDED.access`,
    [roleId, fieldId, access],
  );
}

export async function listFieldPermissions(
  db: Queryable,
  roleId: string,
): Promise<{ fieldId: string; access: FieldAccess }[]> {
  const { rows } = await db.query<FieldPermissionRow>(
    `SELECT field_id, '' AS physical_name, access
       FROM ${CATALOG_SCHEMA}.field_permissions WHERE role_id = $1`,
    [roleId],
  );
  return rows.map((r) => ({ fieldId: r.field_id, access: r.access }));
}
