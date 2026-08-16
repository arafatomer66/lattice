import { describe, expect, it } from 'vitest';
import { field, table } from '../testing/fixtures.ts';
import { ForbiddenError, assertAllowed, assertValidAccess, unwritableKeys, validateRowFilter, visibleTable, writableTable } from './service.ts';
import { accessOf, adminPermissions, type EffectivePermissions, type FieldAccess } from './types.ts';

const orders = table({
  physicalName: 'orders',
  label: 'Orders',
  fields: [
    field({ physicalName: 'order_number', label: 'Order Number', type: 'text' }),
    field({ physicalName: 'cost', label: 'Cost', type: 'currency' }),
    field({ physicalName: 'notes', label: 'Notes', type: 'text' }),
  ],
});

function permissions(
  access: Record<string, FieldAccess> = {},
  table: Partial<EffectivePermissions['table']> = {},
): EffectivePermissions {
  return {
    role: { id: 'role1', appId: 'app1', name: 'Sales' },
    table: {
      tableId: orders.id,
      canCreate: true, canRead: true, canUpdate: true, canDelete: true,
      rowFilter: [],
      ...table,
    },
    fields: new Map(Object.entries(access)),
  };
}

describe('adminPermissions', () => {
  it('allows everything, with no row filter and no field rules', () => {
    const admin = adminPermissions('t1');
    expect(admin.table).toMatchObject({ canCreate: true, canRead: true, canUpdate: true, canDelete: true });
    expect(admin.table.rowFilter).toEqual([]);
    expect(admin.fields.size).toBe(0);
  });
});

describe('accessOf', () => {
  it('defaults a field with no rule to write, so a new field is not invisible', () => {
    expect(accessOf(permissions({ cost: 'read' }), 'notes')).toBe('write');
    expect(accessOf(permissions({ cost: 'read' }), 'cost')).toBe('read');
  });
});

describe('assertAllowed', () => {
  it.each(['create', 'read', 'update', 'delete'] as const)('permits %s when granted', (action) => {
    expect(() => assertAllowed(permissions(), action, orders)).not.toThrow();
  });

  it('refuses an action that was not granted, naming the role and the table', () => {
    const denied = permissions({}, { canDelete: false });
    expect(() => assertAllowed(denied, 'delete', orders)).toThrow(ForbiddenError);
    expect(() => assertAllowed(denied, 'delete', orders)).toThrow(
      /Role "Sales" cannot delete records in "Orders"/,
    );
  });

  it('never blocks an administrator', () => {
    const admin = adminPermissions(orders.id);
    for (const action of ['create', 'read', 'update', 'delete'] as const) {
      expect(() => assertAllowed(admin, action, orders)).not.toThrow();
    }
  });
});

describe('visibleTable', () => {
  it('removes hidden fields entirely, so they never reach the SELECT list', () => {
    const visible = visibleTable(orders, permissions({ cost: 'hidden' }));
    expect(visible.fields.map((f) => f.physicalName)).toEqual(['order_number', 'notes']);
  });

  it('keeps read-only fields, which are visible but not writable', () => {
    const visible = visibleTable(orders, permissions({ cost: 'read' }));
    expect(visible.fields.map((f) => f.physicalName)).toContain('cost');
  });

  it('returns the table untouched when the role has no field rules', () => {
    expect(visibleTable(orders, permissions())).toBe(orders);
  });
});

describe('writableTable', () => {
  it('keeps only fields marked write', () => {
    const writable = writableTable(orders, permissions({ cost: 'read', notes: 'hidden' }));
    expect(writable.fields.map((f) => f.physicalName)).toEqual(['order_number']);
  });
});

describe('unwritableKeys', () => {
  it('names the fields a payload touches that the role may not write', () => {
    const payload = { order_number: 'A-1', cost: 10, notes: 'x' };
    expect(unwritableKeys(orders, permissions({ cost: 'read', notes: 'hidden' }), payload).sort())
      .toEqual(['cost', 'notes']);
  });

  it('ignores keys that are not fields, which ordinary validation already rejects', () => {
    expect(unwritableKeys(orders, permissions({ cost: 'read' }), { nope: 1 })).toEqual([]);
  });

  it('finds nothing when the role has no field rules', () => {
    expect(unwritableKeys(orders, permissions(), { cost: 1 })).toEqual([]);
  });
});

describe('validateRowFilter', () => {
  it('accepts a well-formed filter on a real field', () => {
    expect(validateRowFilter([{ field: 'cost', op: 'gt', value: 100 }], orders)).toEqual([
      { field: 'cost', op: 'gt', value: 100 },
    ]);
  });

  it('accepts a filter on a system column, which is how "only mine" is expressed', () => {
    expect(validateRowFilter([{ field: '_created_by', op: 'isNotEmpty' }], orders)).toEqual([
      { field: '_created_by', op: 'isNotEmpty' },
    ]);
  });

  it('treats absent as no filter at all', () => {
    expect(validateRowFilter(undefined, orders)).toEqual([]);
    expect(validateRowFilter(null, orders)).toEqual([]);
  });

  it.each([
    [{ not: 'an array' }, /must be an array/],
    [['nope'], /must be an object/],
    [[{ op: 'eq' }], /needs a field/],
    [[{ field: 'cost', op: 'dropTable' }], /unknown rowFilter operator/],
    [[{ field: 'nope', op: 'eq', value: 1 }], /not a field on this table/],
  ])('rejects %j at the point it is stored', (bad, message) => {
    expect(() => validateRowFilter(bad, orders)).toThrow(message);
  });
});

describe('assertValidAccess', () => {
  it.each(['hidden', 'read', 'write'])('accepts %s', (value) => {
    expect(assertValidAccess(value)).toBe(value);
  });

  it('rejects anything else', () => {
    expect(() => assertValidAccess('admin')).toThrow(/hidden, read or write/);
  });
});
