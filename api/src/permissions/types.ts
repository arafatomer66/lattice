/**
 * The permission model.
 *
 * Two layers, with deliberately opposite defaults:
 *
 *   - **Table access defaults to denied.** A role with no row for a table cannot
 *     touch it. A model that defaults to allow is one forgotten row away from a
 *     leak, and the forgotten row is always on the table nobody thought about.
 *   - **Field access defaults to writable.** Adding a field should not silently
 *     make it invisible to every role that already exists — that failure is
 *     confusing rather than dangerous, and it surfaces immediately.
 *
 * A request with no role is an administrator. That is the shape real auth will
 * plug into later: `Principal` is the only thing the record layer knows about.
 */

import type { Filter } from '../records/query.ts';

export type FieldAccess = 'hidden' | 'read' | 'write';

export interface RoleDef {
  readonly id: string;
  readonly appId: string;
  readonly name: string;
}

export interface TablePermission {
  readonly tableId: string;
  readonly canCreate: boolean;
  readonly canRead: boolean;
  readonly canUpdate: boolean;
  readonly canDelete: boolean;
  /**
   * Rows this role may see at all, in the same shape as a list filter. It is
   * applied to reads *and* to updates and deletes, so a row you cannot see is
   * also a row you cannot change.
   */
  readonly rowFilter: readonly Filter[];
}

export interface EffectivePermissions {
  readonly role: RoleDef | null;
  readonly table: TablePermission;
  /** physicalName -> access. Absent means write. */
  readonly fields: ReadonlyMap<string, FieldAccess>;
}

/** No role means administrator: every table, every field, no row filter. */
export type Principal = { kind: 'admin' } | { kind: 'role'; roleId: string };

export const ADMIN: Principal = { kind: 'admin' };

export function adminPermissions(tableId: string): EffectivePermissions {
  return {
    role: null,
    table: {
      tableId,
      canCreate: true,
      canRead: true,
      canUpdate: true,
      canDelete: true,
      rowFilter: [],
    },
    fields: new Map(),
  };
}

export function accessOf(permissions: EffectivePermissions, physicalName: string): FieldAccess {
  return permissions.fields.get(physicalName) ?? 'write';
}
