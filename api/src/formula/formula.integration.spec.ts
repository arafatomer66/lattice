/**
 * Formula fields against a real database and a real HTTP surface: they become
 * ordinary columns, get recomputed on every write, and are refused as input.
 *
 * Requires the database: `npm run test:db`.
 */

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getDb } from '../db/pool.ts';
import { bootstrapCatalog } from '../metadata/bootstrap.ts';
import { DB_TESTS_ENABLED, describeColumns } from '../testing/db.ts';
import { createServer } from '../http/app.ts';

let server: Server;
let base: string;

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

describe.skipIf(!DB_TESTS_ENABLED)('formula fields end to end', () => {
  let appId: string;
  let schemaName: string;
  let tableId: string;
  let recordId: string;
  let totalFieldId: string;

  beforeAll(async () => {
    await bootstrapCatalog();
    server = createServer().listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const app = await api('POST', '/api/apps', { label: 'Formula Suite' });
    appId = app.body.id;
    schemaName = app.body.schemaName;

    const table = await api('POST', `/api/apps/${appId}/tables`, {
      label: 'Lines',
      fields: [
        { label: 'Qty', type: 'integer' },
        { label: 'Unit Price', type: 'currency' },
        { label: 'Total', type: 'formula', options: { expression: '{qty} * {unit_price}', resultType: 'currency' } },
        {
          label: 'Total With Tax',
          type: 'formula',
          options: { expression: 'ROUND({total} * 1.2, 2)', resultType: 'currency' },
        },
        {
          label: 'Summary',
          type: 'formula',
          options: {
            expression: 'IF(ISBLANK({qty}), "empty", {qty} & " x " & {unit_price})',
            resultType: 'text',
          },
        },
      ],
    });
    tableId = table.body.id;
    totalFieldId = table.body.fields.find((f: any) => f.physicalName === 'total').id;
  });

  afterAll(async () => {
    if (appId !== undefined) await api('DELETE', `/api/apps/${appId}`);
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  });

  it('gives a formula a real column of its result type', async () => {
    const columns = await describeColumns(schemaName, 'lines');
    expect(columns['total']).toMatchObject({ dataType: 'numeric' });
    expect(columns['summary']).toMatchObject({ dataType: 'text' });
  });

  it('computes formulas on create, in dependency order', async () => {
    const { body } = await api('POST', `/api/apps/${appId}/tables/${tableId}/records`, {
      qty: 3,
      unit_price: 10.5,
    });
    expect(body.fields.total).toBe(31.5);
    expect(body.fields.total_with_tax).toBe(37.8);
    expect(body.fields.summary).toBe('3 x 10.5');
    recordId = body.id;
  });

  it('recomputes on update, including from a field the update did not touch', async () => {
    const { body } = await api('PATCH', `/api/apps/${appId}/tables/${tableId}/records/${recordId}`, {
      qty: 4,
    });
    expect(body.fields.total).toBe(42);
    expect(body.fields.total_with_tax).toBe(50.4);
  });

  it('leaves a formula blank when its inputs are', async () => {
    const { body } = await api('POST', `/api/apps/${appId}/tables/${tableId}/records`, {});
    expect(body.fields.total).toBeNull();
    expect(body.fields.summary).toBe('empty');
  });

  it('refuses a write to a formula field', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables/${tableId}/records`, {
      qty: 1,
      total: 999,
    });
    expect(status).toBe(422);
    expect(body.error.fields[0]).toMatchObject({ field: 'total', message: 'is read-only' });
  });

  it('filters and sorts on a formula, because it is a real column', async () => {
    const filter = encodeURIComponent(JSON.stringify([{ field: 'total', op: 'gt', value: 40 }]));
    const { body } = await api('GET', `/api/apps/${appId}/tables/${tableId}/records?filter=${filter}`);
    expect(body.total).toBe(1);
    expect(body.records[0].fields.total).toBe(42);
  });

  it('checks an expression without saving it', async () => {
    const ok = await api('POST', `/api/apps/${appId}/tables/${tableId}/formula/check`, {
      expression: '{qty} + 1',
    });
    expect(ok.body).toMatchObject({ valid: true, dependsOn: ['qty'] });

    const bad = await api('POST', `/api/apps/${appId}/tables/${tableId}/formula/check`, {
      expression: '{qty} +',
    });
    expect(bad.body.valid).toBe(false);
    expect(bad.body.message).toMatch(/incomplete/);
  });

  it('lists the available functions', async () => {
    const { body } = await api('GET', '/api/formula/functions');
    expect(body.functions).toContain('ROUND');
  });

  it('refuses a formula referring to a field that does not exist', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/tables/${tableId}/fields`, {
      label: 'Broken',
      type: 'formula',
      options: { expression: '{nope} * 2', resultType: 'decimal' },
    });
    expect(status).toBe(400);
    expect(body.error.message).toMatch(/no field called "nope"/);
  });

  it('refuses a formula with no expression or no result type', async () => {
    expect(
      (await api('POST', `/api/apps/${appId}/tables/${tableId}/fields`, { label: 'A', type: 'formula' })).status,
    ).toBe(400);
    expect(
      (await api('POST', `/api/apps/${appId}/tables/${tableId}/fields`, {
        label: 'B', type: 'formula', options: { expression: '1' },
      })).status,
    ).toBe(400);
  });

  it('refuses an edit that would make two formulas depend on each other', async () => {
    const { status, body } = await api(
      'PATCH',
      `/api/apps/${appId}/tables/${tableId}/fields/${totalFieldId}`,
      { options: { expression: '{total_with_tax} / 1.2', resultType: 'currency' } },
    );
    expect(status).toBe(400);
    expect(body.error.message).toMatch(/depend on each other/);
  });

  it('adds a formula to a table that already has rows', async () => {
    const added = await api('POST', `/api/apps/${appId}/tables/${tableId}/fields`, {
      label: 'Double',
      type: 'formula',
      options: { expression: '{qty} * 2', resultType: 'integer' },
    });
    expect(added.status).toBe(201);

    // Existing rows are not backfilled — the column is added empty and fills in
    // on the next write, which the API reports honestly.
    const before = await api('GET', `/api/apps/${appId}/tables/${tableId}/records/${recordId}`);
    expect(before.body.fields.double).toBeNull();

    const after = await api('PATCH', `/api/apps/${appId}/tables/${tableId}/records/${recordId}`, { qty: 5 });
    expect(after.body.fields.double).toBe(10);
  });

  it('refuses to make a formula required', async () => {
    const { status } = await api('POST', `/api/apps/${appId}/tables/${tableId}/fields`, {
      label: 'Req',
      type: 'formula',
      required: true,
      options: { expression: '1', resultType: 'integer' },
    });
    expect(status).toBe(400);
  });
});
