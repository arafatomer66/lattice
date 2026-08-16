import { describe, expect, it } from 'vitest';
import { app, field, table } from '../testing/fixtures.ts';
import { needsTypeChange, planFieldChange, planTableChange } from './diff.ts';
import { renderPlan } from './plan.ts';

const A = app();
const customers = table({ id: 'tbl_customers', physicalName: 'customers', label: 'Customers' });
const others = table({ id: 'tbl_others', physicalName: 'others', label: 'Others' });
const orders = table({ physicalName: 'orders', label: 'Orders' });
const resolve = (id: string) =>
  id === 'tbl_customers' ? customers : id === 'tbl_others' ? others : undefined;

const base = field({ physicalName: 'status', label: 'Status', type: 'text' });

const sqlOf = (from = base, to = base) => renderPlan(planFieldChange(A, orders, from, to, resolve));

describe('needsTypeChange', () => {
  it('is true when the field type changed', () => {
    expect(needsTypeChange(base, { ...base, type: 'integer' })).toBe(true);
  });

  it('is true when only the physical type changed, such as decimal precision', () => {
    const d = field({ physicalName: 'p', type: 'decimal', options: { precision: 8, scale: 2 } });
    expect(needsTypeChange(d, { ...d, options: { precision: 12, scale: 2 } })).toBe(true);
  });

  it('is false for a pure label change', () => {
    expect(needsTypeChange(base, { ...base, label: 'New label' })).toBe(false);
  });
});

describe('planFieldChange', () => {
  it('emits nothing when nothing that reaches Postgres changed', () => {
    expect(planFieldChange(A, orders, base, { ...base, label: 'Renamed' }).statements).toHaveLength(0);
  });

  it('renames before anything else names the column', () => {
    const to = { ...base, physicalName: 'state', required: true };
    const statements = planFieldChange(A, orders, base, to).statements.map((s) => s.sql);

    expect(statements[0]).toContain('RENAME COLUMN "status" TO "state"');
    expect(statements[1]).toContain('"state" SET NOT NULL');
  });

  it('lets the type change carry the rename through, rather than doing both by hand', () => {
    const to = { ...base, physicalName: 'state', type: 'integer' as const };
    const sql = sqlOf(base, to);

    expect(sql).toContain('RENAME COLUMN "status" TO "state"');
    expect(sql).toContain('ADD COLUMN "state__lattice_tmp" bigint');
    expect(sql).not.toContain('"status__lattice_tmp"');
  });

  it('does not re-apply constraints separately when the type changed, since changeType already does', () => {
    const to = { ...base, type: 'integer' as const, required: true };
    const notNulls = planFieldChange(A, orders, base, to).statements.filter((s) =>
      s.sql.includes('SET NOT NULL'),
    );
    expect(notNulls).toHaveLength(1);
  });

  it('drops NOT NULL when a field becomes optional', () => {
    expect(sqlOf({ ...base, required: true }, base)).toContain('DROP NOT NULL');
  });

  it('sets and clears a default', () => {
    expect(sqlOf(base, { ...base, defaultValue: "'draft'" })).toContain(`SET DEFAULT 'draft'`);
    expect(sqlOf({ ...base, defaultValue: "'draft'" }, base)).toContain('DROP DEFAULT');
  });

  it('loosens before it tightens, so a row about to become legal does not block the change', () => {
    const from = { ...base, required: true, type: 'select' as const, options: { choices: ['a'] } };
    const to = { ...from, required: false, options: { choices: ['a', 'b'] } };
    const sql = planFieldChange(A, orders, from, to).statements.map((s) => s.sql);

    const dropNotNull = sql.findIndex((s) => s.includes('DROP NOT NULL'));
    const dropCheck = sql.findIndex((s) => s.includes('DROP CONSTRAINT'));
    const addCheck = sql.findIndex((s) => s.includes('ADD CONSTRAINT'));

    expect(dropNotNull).toBeLessThan(addCheck);
    expect(dropCheck).toBeLessThan(addCheck);
  });

  it('replaces the CHECK when the choices change', () => {
    const from = { ...base, type: 'select' as const, options: { choices: ['a'] } };
    const to = { ...from, options: { choices: ['a', 'b'] } };
    const sql = sqlOf(from, to);

    expect(sql).toContain('DROP CONSTRAINT IF EXISTS "ck_orders_status"');
    expect(sql).toContain(`ADD CONSTRAINT "ck_orders_status" CHECK ("status" IS NULL OR "status" IN ('a', 'b'))`);
  });

  it('leaves the CHECK alone when the choices are unchanged', () => {
    const f = { ...base, type: 'select' as const, options: { choices: ['a'] } };
    expect(sqlOf(f, { ...f, label: 'Renamed' })).not.toContain('CONSTRAINT');
  });

  it('adds and removes uniqueness', () => {
    expect(sqlOf(base, { ...base, unique: true })).toContain('CREATE UNIQUE INDEX "uq_orders_status"');
    expect(sqlOf({ ...base, unique: true }, base)).toContain('DROP INDEX IF EXISTS "app_test"."uq_orders_status"');
  });

  it('rebuilds the foreign key when the relation target changes', () => {
    const from = field({
      physicalName: 'customer', label: 'Customer', type: 'relation',
      options: { relatedTableId: 'tbl_customers' },
    });
    const to = { ...from, options: { relatedTableId: 'tbl_others' } };
    const sql = sqlOf(from, to);

    expect(sql).toContain('DROP CONSTRAINT IF EXISTS "fk_orders_customer"');
    expect(sql).toContain('REFERENCES "app_test"."others" ("_id")');
  });

  it('rebuilds the foreign key when only the delete behaviour changes', () => {
    const from = field({
      physicalName: 'customer', label: 'Customer', type: 'relation',
      options: { relatedTableId: 'tbl_customers', onDelete: 'restrict' },
    });
    const to = { ...from, options: { relatedTableId: 'tbl_customers', onDelete: 'cascade' as const } };
    expect(sqlOf(from, to)).toContain('ON DELETE CASCADE');
  });

  it('leaves the foreign key alone when the relation is unchanged', () => {
    const f = field({
      physicalName: 'customer', label: 'Customer', type: 'relation',
      options: { relatedTableId: 'tbl_customers' },
    });
    expect(sqlOf(f, { ...f, required: true })).not.toContain('FOREIGN KEY');
  });
});

describe('planTableChange', () => {
  it('renames only when the physical name changed', () => {
    expect(planTableChange(A, orders, { ...orders, label: 'Sales' }).statements).toHaveLength(0);
    expect(planTableChange(A, orders, { ...orders, physicalName: 'sales' }).statements[0]?.sql)
      .toContain('RENAME TO "sales"');
  });
});
