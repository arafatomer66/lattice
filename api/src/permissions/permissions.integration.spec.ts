/**
 * Roles enforced against a real database.
 *
 * The point of these is that enforcement is not advisory: a hidden field is
 * absent from the SELECT, and a row outside a role's filter cannot be read,
 * updated or deleted — including by id, which is the check people forget.
 *
 * Requires the database: `npm run test:db`.
 */

import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool } from '../db/pool.ts';
import { bootstrapCatalog } from '../metadata/bootstrap.ts';
import { DB_TESTS_ENABLED } from '../testing/db.ts';
import { createServer } from '../http/app.ts';

let server: Server;
let base: string;

async function api(
  method: string,
  path: string,
  body?: unknown,
  role?: string,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (role !== undefined) headers['x-lattice-role'] = role;

  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

describe.skipIf(!DB_TESTS_ENABLED)('roles and field permissions', () => {
  let appId: string;
  let tableId: string;
  let secretTableId: string;
  let costFieldId: string;
  let notesFieldId: string;
  let salesRole: string;
  let readerRole: string;
  let cheapId: string;
  let expensiveId: string;

  beforeAll(async () => {
    await bootstrapCatalog();
    server = createServer().listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const app = await api('POST', '/api/apps', { label: 'Perm Suite' });
    appId = app.body.id;

    const orders = await api('POST', `/api/apps/${appId}/tables`, {
      label: 'Orders',
      fields: [
        { label: 'Reference', type: 'text', required: true },
        { label: 'Cost', type: 'currency' },
        { label: 'Notes', type: 'text' },
      ],
    });
    tableId = orders.body.id;
    costFieldId = orders.body.fields.find((f: any) => f.physicalName === 'cost').id;
    notesFieldId = orders.body.fields.find((f: any) => f.physicalName === 'notes').id;

    const secret = await api('POST', `/api/apps/${appId}/tables`, {
      label: 'Payroll',
      fields: [{ label: 'Amount', type: 'currency' }],
    });
    secretTableId = secret.body.id;

    salesRole = (await api('POST', `/api/apps/${appId}/roles`, { name: 'Sales' })).body.id;
    readerRole = (await api('POST', `/api/apps/${appId}/roles`, { name: 'Reader' })).body.id;

    cheapId = (await api('POST', `/api/apps/${appId}/tables/${tableId}/records`, {
      reference: 'CHEAP', cost: 50, notes: 'visible',
    })).body.id;
    expensiveId = (await api('POST', `/api/apps/${appId}/tables/${tableId}/records`, {
      reference: 'PRICEY', cost: 5000, notes: 'secret',
    })).body.id;
  });

  afterAll(async () => {
    if (appId !== undefined) await api('DELETE', `/api/apps/${appId}`);
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  });

  it('leaves a request with no role as administrator, so nothing breaks before roles exist', async () => {
    const { status, body } = await api('GET', `/api/apps/${appId}/tables/${tableId}/records`);
    expect(status).toBe(200);
    expect(body.total).toBe(2);
  });

  it('denies a role every table until it is granted one', async () => {
    const { status, body } = await api(
      'GET', `/api/apps/${appId}/tables/${tableId}/records`, undefined, salesRole,
    );
    expect(status).toBe(403);
    expect(body.error.message).toMatch(/Role "Sales" cannot read records in "Orders"/);
  });

  it('rejects a role id that does not exist, without saying which part was wrong', async () => {
    const { status } = await api(
      'GET', `/api/apps/${appId}/tables/${tableId}/records`, undefined,
      '00000000-0000-4000-8000-000000000000',
    );
    expect(status).toBe(403);
  });

  it('grants table access', async () => {
    const granted = await api('PUT', `/api/apps/${appId}/roles/${salesRole}/tables/${tableId}`, {
      canCreate: true, canRead: true, canUpdate: true, canDelete: false,
    });
    expect(granted.status).toBe(200);

    const { status, body } = await api(
      'GET', `/api/apps/${appId}/tables/${tableId}/records`, undefined, salesRole,
    );
    expect(status).toBe(200);
    expect(body.total).toBe(2);
  });

  it('still denies the action that was not granted', async () => {
    const { status } = await api(
      'DELETE', `/api/apps/${appId}/tables/${tableId}/records/${cheapId}`, undefined, salesRole,
    );
    expect(status).toBe(403);
  });

  it('still denies a table that was never granted', async () => {
    const { status } = await api(
      'GET', `/api/apps/${appId}/tables/${secretTableId}/records`, undefined, salesRole,
    );
    expect(status).toBe(403);
  });

  // -- Field-level -------------------------------------------------------

  it('omits a hidden field from every record it returns', async () => {
    await api('PUT', `/api/apps/${appId}/roles/${salesRole}/fields/${costFieldId}`, { access: 'hidden' });

    const { body } = await api('GET', `/api/apps/${appId}/tables/${tableId}/records`, undefined, salesRole);
    expect(body.records[0].fields).not.toHaveProperty('cost');
    expect(body.records[0].fields).toHaveProperty('reference');

    const single = await api(
      'GET', `/api/apps/${appId}/tables/${tableId}/records/${cheapId}`, undefined, salesRole,
    );
    expect(single.body.fields).not.toHaveProperty('cost');
  });

  it('still returns it to an administrator', async () => {
    const { body } = await api('GET', `/api/apps/${appId}/tables/${tableId}/records/${cheapId}`);
    expect(body.fields.cost).toBe(50);
  });

  it('refuses a write to a hidden field, and to a read-only one', async () => {
    await api('PUT', `/api/apps/${appId}/roles/${salesRole}/fields/${notesFieldId}`, { access: 'read' });

    const hidden = await api(
      'PATCH', `/api/apps/${appId}/tables/${tableId}/records/${cheapId}`, { cost: 1 }, salesRole,
    );
    expect(hidden.status).toBe(422);
    expect(hidden.body.error.fields[0]).toMatchObject({ field: 'cost', message: 'is read-only for your role' });

    const readOnly = await api(
      'PATCH', `/api/apps/${appId}/tables/${tableId}/records/${cheapId}`, { notes: 'x' }, salesRole,
    );
    expect(readOnly.status).toBe(422);
  });

  it('allows a write to a field the role may write', async () => {
    const { status, body } = await api(
      'PATCH', `/api/apps/${appId}/tables/${tableId}/records/${cheapId}`, { reference: 'CHEAP-2' }, salesRole,
    );
    expect(status).toBe(200);
    expect(body.fields.reference).toBe('CHEAP-2');
  });

  it('leaves the hidden field untouched by a permitted write', async () => {
    const { body } = await api('GET', `/api/apps/${appId}/tables/${tableId}/records/${cheapId}`);
    expect(body.fields.cost).toBe(50);
  });

  it('restores access when a field rule is set back to write', async () => {
    await api('PUT', `/api/apps/${appId}/roles/${salesRole}/fields/${notesFieldId}`, { access: 'write' });
    const { status } = await api(
      'PATCH', `/api/apps/${appId}/tables/${tableId}/records/${cheapId}`, { notes: 'now allowed' }, salesRole,
    );
    expect(status).toBe(200);
  });

  it('rejects an access level that is not one of the three', async () => {
    const { status } = await api(
      'PUT', `/api/apps/${appId}/roles/${salesRole}/fields/${notesFieldId}`, { access: 'superuser' },
    );
    expect(status).toBe(400);
  });

  // -- Row-level ---------------------------------------------------------

  it('limits a role to the rows its filter allows', async () => {
    await api('PUT', `/api/apps/${appId}/roles/${readerRole}/tables/${tableId}`, {
      canRead: true, canUpdate: true, canDelete: true,
      rowFilter: [{ field: 'cost', op: 'lt', value: 1000 }],
    });

    const { body } = await api('GET', `/api/apps/${appId}/tables/${tableId}/records`, undefined, readerRole);
    expect(body.total).toBe(1);
    expect(body.records[0].fields.reference).toBe('CHEAP-2');
  });

  it('hides an out-of-scope row from a direct fetch by id', async () => {
    const { status } = await api(
      'GET', `/api/apps/${appId}/tables/${tableId}/records/${expensiveId}`, undefined, readerRole,
    );
    expect(status).toBe(404);
  });

  it('refuses to update a row the role cannot see', async () => {
    const { status } = await api(
      'PATCH', `/api/apps/${appId}/tables/${tableId}/records/${expensiveId}`, { notes: 'sneaky' }, readerRole,
    );
    expect(status).toBe(404);

    const check = await api('GET', `/api/apps/${appId}/tables/${tableId}/records/${expensiveId}`);
    expect(check.body.fields.notes).toBe('secret');
  });

  it('refuses to delete a row the role cannot see', async () => {
    const { status } = await api(
      'DELETE', `/api/apps/${appId}/tables/${tableId}/records/${expensiveId}`, undefined, readerRole,
    );
    expect(status).toBe(404);

    const check = await api('GET', `/api/apps/${appId}/tables/${tableId}/records/${expensiveId}`);
    expect(check.body.deletedAt).toBeNull();
  });

  it('cannot be widened by the caller supplying their own filter', async () => {
    const filter = encodeURIComponent(JSON.stringify([{ field: 'cost', op: 'gt', value: 1000 }]));
    const { body } = await api(
      'GET', `/api/apps/${appId}/tables/${tableId}/records?filter=${filter}`, undefined, readerRole,
    );
    // Both filters apply, so asking for the expensive rows returns none rather
    // than replacing the role's own restriction.
    expect(body.total).toBe(0);
  });

  it('validates a row filter when it is stored, not when it is used', async () => {
    const { status, body } = await api('PUT', `/api/apps/${appId}/roles/${readerRole}/tables/${tableId}`, {
      canRead: true,
      rowFilter: [{ field: 'nope', op: 'eq', value: 1 }],
    });
    expect(status).toBe(400);
    expect(body.error.message).toMatch(/not a field on this table/);
  });

  // -- Role management ---------------------------------------------------

  it('lists roles and returns a role permission matrix', async () => {
    const roles = await api('GET', `/api/apps/${appId}/roles`);
    expect(roles.body.roles.map((r: any) => r.name).sort()).toEqual(['Reader', 'Sales']);

    const matrix = await api('GET', `/api/apps/${appId}/roles/${salesRole}/permissions`);
    expect(matrix.body.role.name).toBe('Sales');
    expect(matrix.body.tables).toHaveLength(1);
    expect(matrix.body.fields.length).toBeGreaterThan(0);
  });

  it('refuses a duplicate role name within an app', async () => {
    const { status, body } = await api('POST', `/api/apps/${appId}/roles`, { name: 'Sales' });
    expect(status).toBe(409);
    expect(body.error.message).toMatch(/already exists in this app/);
  });

  it('404s for a role belonging to another app', async () => {
    const other = await api('POST', '/api/apps', { label: 'Other Perm App' });
    const { status } = await api('GET', `/api/apps/${other.body.id}/roles/${salesRole}/permissions`);
    expect(status).toBe(404);
    await api('DELETE', `/api/apps/${other.body.id}`);
  });

  it('drops a role and its permissions together', async () => {
    expect((await api('DELETE', `/api/apps/${appId}/roles/${readerRole}`)).status).toBe(204);
    const { status } = await api(
      'GET', `/api/apps/${appId}/tables/${tableId}/records`, undefined, readerRole,
    );
    expect(status).toBe(403);
  });
});
