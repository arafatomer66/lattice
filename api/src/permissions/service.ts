/**
 * Resolving what a principal may do, and shaping a table to match.
 *
 * The trick that keeps enforcement honest is `visibleTable` / `writableTable`:
 * rather than checking permissions at each call site, a role gets a `TableDef`
 * containing only the fields it may read or write, and the existing query
 * builder and validator do the rest. A hidden column is never in the SELECT
 * list, so there is no path by which it can leak.
 */

import type { Queryable } from '../db/pool.ts';
import { BadRequestError, LatticeError, NotFoundError } from '../errors.ts';
import type { FieldDef, TableDef } from '../metadata/types.ts';
import { FILTER_OPS, type Filter } from '../records/query.ts';
import * as store from './store.ts';
import {
  accessOf,
  adminPermissions,
  type EffectivePermissions,
  type FieldAccess,
  type Principal,
  type RoleDef,
  type TablePermission,
} from './types.ts';

export class ForbiddenError extends LatticeError {
  constructor(message: string) {
    super(message, 403, 'forbidden');
    this.name = 'ForbiddenError';
  }
}

const DENIED = (tableId: string): TablePermission => ({
  tableId,
  canCreate: false,
  canRead: false,
  canUpdate: false,
  canDelete: false,
  rowFilter: [],
});

export async function resolve(
  db: Queryable,
  principal: Principal,
  appId: string,
  tableId: string,
): Promise<EffectivePermissions> {
  if (principal.kind === 'admin') return adminPermissions(tableId);

  const role = await store.findRole(db, principal.roleId);
  if (role === null) throw new ForbiddenError('Unknown role');
  if (role.appId !== appId) {
    // A role from another app is not an error the caller should be able to
    // distinguish from a missing one.
    throw new ForbiddenError('Unknown role');
  }

  const table = (await store.findTablePermission(db, role.id, tableId)) ?? DENIED(tableId);
  const fields = await store.fieldAccessFor(db, role.id, tableId);

  return { role, table, fields };
}

export type Action = 'create' | 'read' | 'update' | 'delete';

const ALLOWS: Record<Action, (p: TablePermission) => boolean> = {
  create: (p) => p.canCreate,
  read: (p) => p.canRead,
  update: (p) => p.canUpdate,
  delete: (p) => p.canDelete,
};

export function assertAllowed(
  permissions: EffectivePermissions,
  action: Action,
  table: TableDef,
): void {
  if (!ALLOWS[action](permissions.table)) {
    const who = permissions.role === null ? 'You' : `Role "${permissions.role.name}"`;
    throw new ForbiddenError(`${who} cannot ${action} records in "${table.label}"`);
  }
}

/** The table as this principal may read it: hidden fields removed entirely. */
export function visibleTable(table: TableDef, permissions: EffectivePermissions): TableDef {
  if (permissions.fields.size === 0) return table;
  return {
    ...table,
    fields: table.fields.filter((f) => accessOf(permissions, f.physicalName) !== 'hidden'),
  };
}

/** The table as this principal may write it: only fields marked writable. */
export function writableTable(table: TableDef, permissions: EffectivePermissions): TableDef {
  if (permissions.fields.size === 0) return table;
  return {
    ...table,
    fields: table.fields.filter((f) => accessOf(permissions, f.physicalName) === 'write'),
  };
}

/**
 * The fields a payload touches that this principal may not write.
 *
 * Reported separately from ordinary validation so the message can say "you may
 * not change this" rather than "this is not a field", which would be a lie the
 * user cannot act on.
 */
export function unwritableKeys(
  table: TableDef,
  permissions: EffectivePermissions,
  payload: Record<string, unknown>,
): string[] {
  if (permissions.fields.size === 0) return [];
  return Object.keys(payload).filter((key) => {
    const field = table.fields.find((f) => f.physicalName === key);
    return field !== undefined && accessOf(permissions, key) !== 'write';
  });
}

/**
 * Validate a row filter before it is stored.
 *
 * It reaches the query builder later, where a malformed operator would be a
 * 500 on someone else's request, so it is checked at the point it is written.
 */
export function validateRowFilter(value: unknown, table: TableDef): Filter[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadRequestError('rowFilter must be an array');

  const ops: ReadonlySet<string> = new Set(FILTER_OPS);
  const systemColumns = ['_id', '_created_at', '_updated_at', '_deleted_at', '_created_by', '_updated_by'];

  return value.map((entry): Filter => {
    if (typeof entry !== 'object' || entry === null) {
      throw new BadRequestError('each rowFilter entry must be an object');
    }
    const { field, op, value: v } = entry as Record<string, unknown>;

    if (typeof field !== 'string') throw new BadRequestError('each rowFilter entry needs a field');
    if (typeof op !== 'string' || !ops.has(op)) {
      throw new BadRequestError(`unknown rowFilter operator "${String(op)}"`);
    }
    if (
      !systemColumns.includes(field) &&
      !table.fields.some((f: FieldDef) => f.physicalName === field)
    ) {
      throw new BadRequestError(`rowFilter refers to "${field}", which is not a field on this table`);
    }

    return v === undefined ? { field, op: op as Filter['op'] } : { field, op: op as Filter['op'], value: v };
  });
}

export function assertValidAccess(value: unknown): FieldAccess {
  if (value !== 'hidden' && value !== 'read' && value !== 'write') {
    throw new BadRequestError('access must be hidden, read or write');
  }
  return value;
}

export async function requireRole(db: Queryable, appId: string, roleId: string): Promise<RoleDef> {
  const role = await store.findRole(db, roleId);
  if (role === null || role.appId !== appId) throw new NotFoundError('Role');
  return role;
}

export { store };
