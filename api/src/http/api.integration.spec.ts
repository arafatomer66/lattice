/**
 * The whole stack over real HTTP against real Postgres: designer creates a
 * schema, records go in and out of the tables it generated, and a type change
 * migrates the data that is already there.
 *
 * Requires the database: `npm run test:db`.
 */

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getDb } from '../db/pool.ts';
import { bootstrapCatalog } from '../metadata/bootstrap.ts';
import { DB_TESTS_ENABLED } from '../testing/db.ts';
import { createServer } from './app.ts';

let server: Server;
let base: string;

interface Json {
  status: number;
  body: any;
}

async function api(method: string, path: string, body?: unknown): Promise<Json> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

describe.skipIf(!DB_TESTS_ENABLED)('API end to end', () => {
  let appId: string;
  let customersId: string;
  let ordersId: string;
  let totalFieldId: string;
  let customerRecordId: string;
  let orderRecordId: string;

  beforeAll(async () => {
    await bootstrapCatalog(getDb());
    server = createServer().listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (appId !== undefined) await api('DELETE', `/api/apps/${appId}`);
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  });

  it('reports health', async () => {
    expect(await api('GET', '/health')).toMatchObject({ status: 200, body: { status: 'ok' } });
  });

  // -- Designer -----------------------------------------------------------

  it('creates an app and gives it its own schema', async () => {
    const { status, body } = await api('POST', '/api/apps', { label: 'Test Suite CRM' });
    expect(status).toBe(201);
    expect(body.schemaName).toMatch(/^app_test_suite_crm/);
    appId = body.id;
  });

  it('refuses an app with no label', async () => {
    expect(await api('POST', '/api/apps', { label: '' })).toMatchObject({ status: 400 });
  });

  it('creates a table with fields', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables`, {
      label: 'Customers',
      fields: [
        { label: 'Name', type: 'text', required: true },
        { label: 'Email', type: 'email', unique: true },
      ],
    });
    expect(status).toBe(201);
    expect(body.physicalName).toBe('customers');
    expect(body.fields.map((f: any) => f.physicalName)).toEqual(['name', 'email']);
    customersId = body.id;
  });

  it('gives two fields with the same label distinct physical names', async () => {
    const { body } = await api('POST', `/api/apps/${appId}/tables`, {
      label: 'Dupes',
      fields: [
        { label: 'Name', type: 'text' },
        { label: 'Name', type: 'text' },
      ],
    });
    expect(body.fields.map((f: any) => f.physicalName)).toEqual(['name', 'name_2']);
    await api('DELETE', `/api/apps/${appId}/tables/${body.id}`);
  });

  it('creates a second table that relates to the first', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables`, {
      label: 'Orders',
      fields: [
        { label: 'Order Number', type: 'text', required: true, unique: true },
        { label: 'Status', type: 'select', options: { choices: ['draft', 'sent', 'paid'] }, defaultValue: "'draft'" },
        { label: 'Total', type: 'currency' },
        { label: 'Customer', type: 'relation', options: { relatedTableId: customersId, onDelete: 'restrict' } },
      ],
    });
    expect(status).toBe(201);
    ordersId = body.id;
    totalFieldId = body.fields.find((f: any) => f.physicalName === 'total').id;
  });

  it('refuses a relation pointing outside the app', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables`, {
      label: 'Bad',
      fields: [
        {
          label: 'Ref',
          type: 'relation',
          options: { relatedTableId: '00000000-0000-4000-8000-000000000000' },
        },
      ],
    });
    expect(status).toBe(400);
    expect(body.error.message).toMatch(/not in this app/);
  });

  it('refuses a default that is an expression rather than a literal', async () => {
    const { status } = await api('POST', `/api/apps/${appId}/tables/${ordersId}/fields`, {
      label: 'Sneaky',
      type: 'text',
      defaultValue: '(SELECT 1)',
    });
    expect(status).toBe(400);
  });

  it('returns the whole schema', async () => {
    const { body } = await api('GET', `/api/apps/${appId}/schema`);
    expect(body.tables.map((t: any) => t.physicalName).sort()).toEqual(['customers', 'orders']);
  });

  // -- Records ------------------------------------------------------------

  it('creates a record and fills the system columns', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables/${customersId}/records`, {
      name: 'Acme Ltd',
      email: 'ops@acme.test',
    });
    expect(status).toBe(201);
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.fields).toEqual({ name: 'Acme Ltd', email: 'ops@acme.test' });
    expect(body.deletedAt).toBeNull();
    customerRecordId = body.id;
  });

  it('applies the column default when a field is omitted', async () => {
    const { body } = await api('POST', `/api/apps/${appId}/tables/${ordersId}/records`, {
      order_number: 'SO-1001',
      total: 1250.5,
      customer: customerRecordId,
    });
    expect(body.fields.status).toBe('draft');
    expect(body.fields.total).toBe(1250.5);
    orderRecordId = body.id;
  });

  it('rejects a value outside a select field choices, naming the field', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables/${ordersId}/records`, {
      order_number: 'SO-X',
      status: 'archived',
    });
    expect(status).toBe(422);
    expect(body.error.fields).toEqual([
      { field: 'status', message: 'must be one of: draft, sent, paid' },
    ]);
  });

  it('rejects an unknown field rather than dropping it', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables/${ordersId}/records`, {
      order_number: 'SO-Y',
      nope: 1,
    });
    expect(status).toBe(422);
    expect(body.error.fields[0].field).toBe('nope');
  });

  it('turns a unique violation into a conflict that names the field', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables/${ordersId}/records`, {
      order_number: 'SO-1001',
    });
    expect(status).toBe(409);
    expect(body.error.message).toMatch(/Order Number must be unique/);
  });

  it('rejects a relation to a record that does not exist', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables/${ordersId}/records`, {
      order_number: 'SO-1002',
      customer: '00000000-0000-4000-8000-000000000000',
    });
    expect(status).toBe(400);
    expect(body.error.message).toMatch(/does not exist/);
  });

  it('updates only the fields supplied', async () => {
    const { body } = await api('PATCH', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}`, {
      status: 'sent',
    });
    expect(body.fields.status).toBe('sent');
    expect(body.fields.order_number).toBe('SO-1001');
    expect(body.updatedAt >= body.createdAt).toBe(true);
  });

  it('filters, sorts and paginates', async () => {
    await api('POST', `/api/apps/${appId}/tables/${ordersId}/records`, { order_number: 'SO-1003' });

    const filter = encodeURIComponent(JSON.stringify([{ field: 'status', op: 'eq', value: 'sent' }]));
    const filtered = await api('GET', `/api/apps/${appId}/tables/${ordersId}/records?filter=${filter}`);
    expect(filtered.body.total).toBe(1);

    const sorted = await api('GET', `/api/apps/${appId}/tables/${ordersId}/records?sort=order_number:asc&limit=1`);
    expect(sorted.body.records).toHaveLength(1);
    expect(sorted.body.records[0].fields.order_number).toBe('SO-1001');
    expect(sorted.body.total).toBe(2);
  });

  it('searches across text fields', async () => {
    const { body } = await api('GET', `/api/apps/${appId}/tables/${customersId}/records?search=acme`);
    expect(body.total).toBe(1);
  });

  it('rejects a filter on a field that does not exist', async () => {
    const filter = encodeURIComponent(JSON.stringify([{ field: 'nope', op: 'eq', value: 1 }]));
    const { status } = await api('GET', `/api/apps/${appId}/tables/${ordersId}/records?filter=${filter}`);
    expect(status).toBe(422);
  });

  it('soft-deletes, hides, and restores a record', async () => {
    const deleted = await api('DELETE', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}`);
    expect(deleted.status).toBe(204);

    const hidden = await api('GET', `/api/apps/${appId}/tables/${ordersId}/records`);
    expect(hidden.body.records.map((r: any) => r.id)).not.toContain(orderRecordId);

    const withDeleted = await api('GET', `/api/apps/${appId}/tables/${ordersId}/records?includeDeleted=true`);
    expect(withDeleted.body.records.map((r: any) => r.id)).toContain(orderRecordId);

    const restored = await api('POST', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}/restore`);
    expect(restored.body.deletedAt).toBeNull();
  });

  it('frees a unique value while a row is soft-deleted', async () => {
    await api('DELETE', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}`);

    const reused = await api('POST', `/api/apps/${appId}/tables/${ordersId}/records`, {
      order_number: 'SO-1001',
    });
    expect(reused.status).toBe(201);

    await api('DELETE', `/api/apps/${appId}/tables/${ordersId}/records/${reused.body.id}`);
    await api('POST', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}/restore`);
  });

  it('404s for a record that is not there', async () => {
    const { status } = await api(
      'GET',
      `/api/apps/${appId}/tables/${ordersId}/records/00000000-0000-4000-8000-000000000000`,
    );
    expect(status).toBe(404);
  });

  it('404s for a table id belonging to another app', async () => {
    const other = await api('POST', '/api/apps', { label: 'Other App' });
    const { status } = await api('GET', `/api/apps/${other.body.id}/tables/${ordersId}/records`);
    expect(status).toBe(404);
    await api('DELETE', `/api/apps/${other.body.id}`);
  });

  // -- Schema evolution with data in place --------------------------------

  it('previews a lossy type change without performing it', async () => {
    const { body } = await api(
      'POST',
      `/api/apps/${appId}/tables/${ordersId}/fields/${totalFieldId}/preview`,
      { type: 'integer' },
    );

    expect(body.destructive).toBe(true);
    expect(body.warnings.map((w: any) => w.code)).toContain('lossyCast');
    expect(body.statements.map((s: any) => s.sql).join('\n')).not.toContain('ALTER COLUMN "total" TYPE');

    const unchanged = await api('GET', `/api/apps/${appId}/schema`);
    const orders = unchanged.body.tables.find((t: any) => t.id === ordersId);
    expect(orders.fields.find((f: any) => f.id === totalFieldId).type).toBe('currency');
  });

  it('refuses a destructive change until it is confirmed', async () => {
    const { status, body } = await api(
      'PATCH',
      `/api/apps/${appId}/tables/${ordersId}/fields/${totalFieldId}`,
      { type: 'integer' },
    );
    expect(status).toBe(409);
    expect(body.error.code).toBe('confirmationRequired');
  });

  it('migrates the existing data when the change is confirmed', async () => {
    const { status, body } = await api(
      'PATCH',
      `/api/apps/${appId}/tables/${ordersId}/fields/${totalFieldId}?confirm=true`,
      { type: 'integer' },
    );
    expect(status).toBe(200);
    expect(body.field.type).toBe('integer');

    const record = await api('GET', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}`);
    expect(record.body.fields.total).toBe(1251);
  });

  it('adds a field to a table that already has rows', async () => {
    const added = await api('POST', `/api/apps/${appId}/tables/${ordersId}/fields`, {
      label: 'Notes',
      type: 'longText',
    });
    expect(added.status).toBe(201);

    const record = await api('GET', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}`);
    expect(record.body.fields.notes).toBeNull();
  });

  it('renames a column without losing its data', async () => {
    const { body: schemaBody } = await api('GET', `/api/apps/${appId}/schema`);
    const orders = schemaBody.tables.find((t: any) => t.id === ordersId);
    const field = orders.fields.find((f: any) => f.physicalName === 'notes');

    await api('PATCH', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}`, {
      notes: 'keep me',
    });
    await api('PATCH', `/api/apps/${appId}/tables/${ordersId}/fields/${field.id}`, {
      label: 'Internal Notes',
      physicalName: 'internal_notes',
    });

    const record = await api('GET', `/api/apps/${appId}/tables/${ordersId}/records/${orderRecordId}`);
    expect(record.body.fields.internal_notes).toBe('keep me');
    expect(record.body.fields.notes).toBeUndefined();
  });

  it('refuses to drop a table another table still points at', async () => {
    const { status, body } = await api('DELETE', `/api/apps/${appId}/tables/${customersId}`);
    expect(status).toBe(409);
    expect(body.error.message).toMatch(/still referenced by/);
  });

  it('404s on an unknown endpoint', async () => {
    expect(await api('GET', '/api/nope')).toMatchObject({ status: 404 });
  });
});
