/**
 * Proves the generated SQL is actually valid Postgres and behaves the way the
 * unit tests assume. Unit tests assert on strings; only this file can catch a
 * plan that reads perfectly and then fails at `CREATE TABLE`.
 *
 * Requires the database: `npm run test:db`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app, field, table } from '../testing/fixtures.ts';
import {
  DB_TESTS_ENABLED,
  describeColumns,
  dropSchemaIfExists,
  getPool,
  listConstraints,
  listIndexes,
  scratchSchema,
} from '../testing/db.ts';
import { closePool } from '../db/pool.ts';
import { executePlan, DestructivePlanError } from './executor.ts';
import {
  addColumn,
  changeType,
  createSchema,
  createTable,
  dropColumn,
  renameColumn,
  renameTable,
} from './generator.ts';
import { makePlan, mergePlans, statement } from './plan.ts';

const SCHEMA = scratchSchema('ddl');
const A = app({ schemaName: SCHEMA });

const customers = table({
  id: 'tbl_customers',
  physicalName: 'customers',
  label: 'Customers',
  fields: [field({ physicalName: 'name', label: 'Name', type: 'text', required: true })],
});

const orders = table({
  id: 'tbl_orders',
  physicalName: 'orders',
  label: 'Orders',
  fields: [
    field({ physicalName: 'order_number', label: 'Order Number', type: 'text', required: true, unique: true }),
    field({ physicalName: 'status', label: 'Status', type: 'select', options: { choices: ['draft', 'sent'] } }),
    field({ physicalName: 'total', label: 'Total', type: 'currency' }),
    field({ physicalName: 'qty', label: 'Qty', type: 'integer' }),
    field({ physicalName: 'seq', label: 'Seq', type: 'autonumber' }),
    field({ physicalName: 'tags', label: 'Tags', type: 'multiSelect', options: { choices: ['rush', 'vip'] } }),
    field({ physicalName: 'contact', label: 'Contact', type: 'email' }),
    field({
      physicalName: 'customer',
      label: 'Customer',
      type: 'relation',
      options: { relatedTableId: 'tbl_customers', onDelete: 'cascade' },
    }),
  ],
});

const resolve = (id: string) => (id === 'tbl_customers' ? customers : undefined);

const qualified = (t: string) => `"${SCHEMA}"."${t}"`;

describe.skipIf(!DB_TESTS_ENABLED)('DDL against live Postgres', () => {
  beforeAll(async () => {
    await dropSchemaIfExists(SCHEMA);
    await executePlan(
      mergePlans(
        createSchema(A),
        createTable(A, customers),
        createTable(A, orders, resolve),
      ),
    );
  });

  afterAll(async () => {
    await dropSchemaIfExists(SCHEMA);
    await closePool();
  });

  it('creates the physical columns the type map promised', async () => {
    const cols = await describeColumns(SCHEMA, 'orders');

    expect(cols['order_number']).toMatchObject({ dataType: 'text', nullable: false });
    expect(cols['total']).toMatchObject({ dataType: 'numeric' });
    expect(cols['qty']).toMatchObject({ dataType: 'bigint' });
    expect(cols['tags']).toMatchObject({ dataType: 'ARRAY' });
    expect(cols['customer']).toMatchObject({ dataType: 'uuid' });
    expect(cols['_deleted_at']).toMatchObject({ nullable: true });
  });

  it('names the primary key and indexes the way the generator said it would', async () => {
    expect(await listConstraints(SCHEMA, 'orders')).toEqual(
      expect.arrayContaining(['pk_orders', 'ck_orders_status', 'ck_orders_tags', 'ck_orders_contact', 'fk_orders_customer']),
    );
    expect(await listIndexes(SCHEMA, 'orders')).toEqual(
      expect.arrayContaining(['uq_orders_order_number', 'ix_orders__deleted_at', 'ix_orders_customer']),
    );
  });

  it('fills _id and the timestamps without the caller supplying them', async () => {
    const { rows } = await getPool().query<{ _id: string; _created_at: Date; seq: number }>(
      `INSERT INTO ${qualified('orders')} ("order_number") VALUES ('A-1') RETURNING "_id", "_created_at", "seq"`,
    );
    expect(rows[0]?._id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows[0]?._created_at).toBeInstanceOf(Date);
    expect(rows[0]?.seq).toBe(1);
  });

  it('increments autonumber per row', async () => {
    const { rows } = await getPool().query<{ seq: number }>(
      `INSERT INTO ${qualified('orders')} ("order_number") VALUES ('A-2') RETURNING "seq"`,
    );
    expect(rows[0]?.seq).toBe(2);
  });

  it('rejects a select value outside the configured choices', async () => {
    await expect(
      getPool().query(
        `INSERT INTO ${qualified('orders')} ("order_number", "status") VALUES ('A-3', 'archived')`,
      ),
    ).rejects.toThrow(/ck_orders_status/);
  });

  it('accepts a configured select value', async () => {
    await expect(
      getPool().query(
        `INSERT INTO ${qualified('orders')} ("order_number", "status") VALUES ('A-4', 'sent')`,
      ),
    ).resolves.toBeDefined();
  });

  it('rejects a multiSelect array containing an unknown choice', async () => {
    await expect(
      getPool().query(
        `INSERT INTO ${qualified('orders')} ("order_number", "tags") VALUES ('A-5', ARRAY['rush','nope'])`,
      ),
    ).rejects.toThrow(/ck_orders_tags/);
  });

  it('rejects a malformed email', async () => {
    await expect(
      getPool().query(
        `INSERT INTO ${qualified('orders')} ("order_number", "contact") VALUES ('A-6', 'not-an-email')`,
      ),
    ).rejects.toThrow(/ck_orders_contact/);
  });

  it('enforces uniqueness on live rows', async () => {
    await expect(
      getPool().query(`INSERT INTO ${qualified('orders')} ("order_number") VALUES ('A-1')`),
    ).rejects.toThrow(/uq_orders_order_number/);
  });

  it('frees a unique value once its row is soft-deleted', async () => {
    await getPool().query(
      `UPDATE ${qualified('orders')} SET "_deleted_at" = now() WHERE "order_number" = 'A-1'`,
    );
    await expect(
      getPool().query(`INSERT INTO ${qualified('orders')} ("order_number") VALUES ('A-1')`),
    ).resolves.toBeDefined();
  });

  it('cascades a delete through the relation', async () => {
    const { rows } = await getPool().query<{ _id: string }>(
      `INSERT INTO ${qualified('customers')} ("name") VALUES ('Acme') RETURNING "_id"`,
    );
    const customerId = rows[0]!._id;

    await getPool().query(
      `INSERT INTO ${qualified('orders')} ("order_number", "customer") VALUES ('C-1', $1)`,
      [customerId],
    );
    await getPool().query(`DELETE FROM ${qualified('customers')} WHERE "_id" = $1`, [customerId]);

    const after = await getPool().query(
      `SELECT 1 FROM ${qualified('orders')} WHERE "order_number" = 'C-1'`,
    );
    expect(after.rowCount).toBe(0);
  });

  it('refuses a foreign key value that does not exist', async () => {
    await expect(
      getPool().query(
        `INSERT INTO ${qualified('orders')} ("order_number", "customer") VALUES ('C-2', '00000000-0000-0000-0000-000000000000')`,
      ),
    ).rejects.toThrow(/fk_orders_customer/);
  });
});

describe.skipIf(!DB_TESTS_ENABLED)('type changes against live Postgres', () => {
  const SCHEMA2 = scratchSchema('cast');
  const B = app({ schemaName: SCHEMA2 });
  const amount = field({ physicalName: 'amount', label: 'Amount', type: 'text' });
  const t = table({ physicalName: 'things', label: 'Things', fields: [amount] });

  beforeAll(async () => {
    await dropSchemaIfExists(SCHEMA2);
    await executePlan(mergePlans(createSchema(B), createTable(B, t)));
    await getPool().query(
      `INSERT INTO "${SCHEMA2}"."things" ("amount") VALUES ('42'), ('7'), ('not a number'), (NULL)`,
    );
  });

  afterAll(async () => {
    await dropSchemaIfExists(SCHEMA2);
  });

  it('converts what it can and empties what it cannot, without erroring', async () => {
    await executePlan(changeType(B, t, amount, { ...amount, type: 'integer' }), {
      allowDestructive: true,
    });

    const { rows } = await getPool().query<{ amount: number | null }>(
      `SELECT "amount" FROM "${SCHEMA2}"."things" ORDER BY "amount" NULLS LAST`,
    );
    expect(rows.map((r) => r.amount)).toEqual([7, 42, null, null]);
  });

  it('ends with a column of the new physical type and no leftover temp column', async () => {
    const cols = await describeColumns(SCHEMA2, 'things');
    expect(cols['amount']?.dataType).toBe('bigint');
    expect(cols['amount__lattice_tmp']).toBeUndefined();
  });

  it('re-applies constraints the column drop removed', async () => {
    const int = { ...amount, type: 'integer' as const };
    await getPool().query(`DELETE FROM "${SCHEMA2}"."things" WHERE "amount" IS NULL`);

    await executePlan(
      changeType(B, t, int, { ...int, type: 'text', required: true, unique: true }),
      { allowDestructive: true },
    );

    const cols = await describeColumns(SCHEMA2, 'things');
    expect(cols['amount']).toMatchObject({ dataType: 'text', nullable: false });
    expect(await listIndexes(SCHEMA2, 'things')).toContain('uq_things_amount');
  });
});

describe.skipIf(!DB_TESTS_ENABLED)('renames and transactional safety', () => {
  const SCHEMA3 = scratchSchema('tx');
  const C = app({ schemaName: SCHEMA3 });
  const name = field({ physicalName: 'name', label: 'Name', type: 'text' });
  const t = table({ physicalName: 'widgets', label: 'Widgets', fields: [name] });

  beforeAll(async () => {
    await dropSchemaIfExists(SCHEMA3);
    await executePlan(mergePlans(createSchema(C), createTable(C, t)));
    await getPool().query(`INSERT INTO "${SCHEMA3}"."widgets" ("name") VALUES ('kept')`);
  });

  afterAll(async () => {
    await dropSchemaIfExists(SCHEMA3);
  });

  it('renames a column without touching the data in it', async () => {
    await executePlan(renameColumn(C, t, name, 'label'));
    const { rows } = await getPool().query<{ label: string }>(
      `SELECT "label" FROM "${SCHEMA3}"."widgets"`,
    );
    expect(rows[0]?.label).toBe('kept');
  });

  it('renames a table without touching the data in it', async () => {
    await executePlan(renameTable(C, t, 'gadgets'));
    const { rows } = await getPool().query(`SELECT "label" FROM "${SCHEMA3}"."gadgets"`);
    expect(rows).toHaveLength(1);
  });

  it('rolls the whole plan back when a later statement fails', async () => {
    const renamed = { ...t, physicalName: 'gadgets' };
    const good = addColumn(C, renamed, field({ physicalName: 'extra', label: 'Extra', type: 'text' }));
    const bad = makePlan([
      statement({ sql: `ALTER TABLE "${SCHEMA3}"."gadgets" ADD COLUMN "extra" text`, description: 'duplicate' }),
    ]);

    await expect(executePlan(mergePlans(good, bad))).rejects.toThrow(/already exists/);

    const cols = await describeColumns(SCHEMA3, 'gadgets');
    expect(cols['extra']).toBeUndefined();
  });

  it('refuses a destructive plan unless the caller opts in', async () => {
    const renamed = { ...t, physicalName: 'gadgets' };
    const drop = dropColumn(C, renamed, { ...name, physicalName: 'label' });

    await expect(executePlan(drop)).rejects.toBeInstanceOf(DestructivePlanError);
    await expect(executePlan(drop, { allowDestructive: true })).resolves.toBeDefined();

    const cols = await describeColumns(SCHEMA3, 'gadgets');
    expect(cols['label']).toBeUndefined();
  });
});
