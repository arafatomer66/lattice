/**
 * Builds a small app end to end against a running API, printing what happens.
 *
 * This is the thirty-second answer to "what does Lattice actually do": define
 * two tables, put records in them, then change a field's type and watch the
 * existing data migrate.
 *
 * Usage: npm start (in one terminal), then npm run demo.
 */

const BASE = process.env['LATTICE_API'] ?? 'http://localhost:4400';

interface ApiResult {
  status: number;
  body: any;
}

async function api(method: string, path: string, body?: unknown): Promise<ApiResult> {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = text === '' ? null : JSON.parse(text);

  if (response.status >= 400) {
    throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(parsed)}`);
  }
  return { status: response.status, body: parsed };
}

function heading(text: string): void {
  console.log(`\n\x1b[1m${text}\x1b[0m`);
}

function line(label: string, value: unknown): void {
  console.log(`  ${label.padEnd(22)} ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

async function main(): Promise<void> {
  await api('GET', '/health');

  heading('1. Create an app');
  const { body: app } = await api('POST', '/api/apps', { label: 'Demo Workshop' });
  line('app', app.label);
  line('postgres schema', app.schemaName);

  heading('2. Design two tables');
  const { body: customers } = await api('POST', `/api/apps/${app.id}/tables`, {
    label: 'Customers',
    fields: [
      { label: 'Name', type: 'text', required: true },
      { label: 'Email', type: 'email', unique: true },
      { label: 'Joined', type: 'date' },
    ],
  });
  line('customers table', customers.physicalName);
  line('columns', customers.fields.map((f: any) => `${f.physicalName}`).join(', '));

  const { body: jobs } = await api('POST', `/api/apps/${app.id}/tables`, {
    label: 'Repair Jobs',
    fields: [
      { label: 'Reference', type: 'text', required: true, unique: true },
      { label: 'Customer', type: 'relation', options: { relatedTableId: customers.id, onDelete: 'restrict' } },
      { label: 'Status', type: 'select', options: { choices: ['booked', 'in progress', 'done'] }, defaultValue: "'booked'" },
      { label: 'Quoted', type: 'currency' },
      { label: 'Tags', type: 'multiSelect', options: { choices: ['warranty', 'urgent'] } },
    ],
  });
  line('jobs table', jobs.physicalName);
  line('columns', jobs.fields.map((f: any) => `${f.physicalName}`).join(', '));

  heading('3. Add records');
  const { body: acme } = await api('POST', `/api/apps/${app.id}/tables/${customers.id}/records`, {
    name: 'Acme Ltd',
    email: 'ops@acme.test',
    joined: '2026-01-15',
  });
  line('customer', acme.fields.name);

  for (const [reference, quoted, tags] of [
    ['JOB-001', 249.99, ['urgent']],
    ['JOB-002', 89.5, []],
    ['JOB-003', 1499.0, ['warranty', 'urgent']],
  ] as const) {
    const { body } = await api('POST', `/api/apps/${app.id}/tables/${jobs.id}/records`, {
      reference,
      customer: acme.id,
      quoted,
      tags,
    });
    line(body.fields.reference, `${body.fields.status} · ${body.fields.quoted}`);
  }

  heading('4. Validation the database enforces, reported per field');
  for (const [what, payload] of [
    ['unknown choice', { reference: 'JOB-004', status: 'cancelled' }],
    ['duplicate reference', { reference: 'JOB-001' }],
    ['missing required', { quoted: 10 }],
  ] as const) {
    try {
      await api('POST', `/api/apps/${app.id}/tables/${jobs.id}/records`, payload);
      line(what, 'unexpectedly accepted');
    } catch (error) {
      line(what, String(error).split('->')[1]?.trim() ?? String(error));
    }
  }

  heading('5. Query the generated table');
  const filter = encodeURIComponent(JSON.stringify([{ field: 'quoted', op: 'gt', value: 100 }]));
  const { body: list } = await api(
    'GET',
    `/api/apps/${app.id}/tables/${jobs.id}/records?filter=${filter}&sort=quoted:desc`,
  );
  line('quoted over 100', list.records.map((r: any) => `${r.fields.reference}=${r.fields.quoted}`).join(', '));
  line('total matching', list.total);

  heading('6. Change a field type with data already in it');
  const quotedField = jobs.fields.find((f: any) => f.physicalName === 'quoted');
  const { body: preview } = await api(
    'POST',
    `/api/apps/${app.id}/tables/${jobs.id}/fields/${quotedField.id}/preview`,
    { type: 'integer' },
  );
  console.log('  planned SQL:');
  for (const statement of preview.statements) console.log(`    ${statement.sql}`);
  for (const warning of preview.warnings) line('warning', warning.message);

  try {
    await api('PATCH', `/api/apps/${app.id}/tables/${jobs.id}/fields/${quotedField.id}`, { type: 'integer' });
  } catch {
    line('without confirm', 'refused, as designed');
  }

  await api('PATCH', `/api/apps/${app.id}/tables/${jobs.id}/fields/${quotedField.id}?confirm=true`, {
    type: 'integer',
  });
  const { body: after } = await api('GET', `/api/apps/${app.id}/tables/${jobs.id}/records?sort=reference:asc`);
  line('after migration', after.records.map((r: any) => `${r.fields.reference}=${r.fields.quoted}`).join(', '));

  heading('7. Soft delete and restore');
  const first = after.records[0];
  await api('DELETE', `/api/apps/${app.id}/tables/${jobs.id}/records/${first.id}`);
  const { body: hidden } = await api('GET', `/api/apps/${app.id}/tables/${jobs.id}/records`);
  line('visible after delete', hidden.total);
  await api('POST', `/api/apps/${app.id}/tables/${jobs.id}/records/${first.id}/restore`);
  const { body: back } = await api('GET', `/api/apps/${app.id}/tables/${jobs.id}/records`);
  line('visible after restore', back.total);

  heading('Done');
  console.log(`  Inspect it directly:`);
  console.log(`    psql postgres://lattice:lattice@localhost:5440/lattice -c '\\d "${app.schemaName}"."${jobs.physicalName}"'`);
  console.log(`  Or clean up:`);
  console.log(`    curl -X DELETE ${BASE}/api/apps/${app.id}\n`);
}

main().catch((error: unknown) => {
  console.error('\ndemo failed:', error instanceof Error ? error.message : error);
  console.error('is the API running? `npm start`');
  process.exit(1);
});
