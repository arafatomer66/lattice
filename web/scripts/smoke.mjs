/**
 * Drives the real UI in headless Chrome over CDP.
 *
 * The unit and integration suites cover the API; this covers the thing nothing
 * else does — that the app boots in a browser, renders what the API returns,
 * and that clicking through the designer and the record form actually works.
 *
 * Usage: node scripts/smoke.mjs [baseUrl]
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.argv[2] ?? 'http://localhost:4200';
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 9333;

const profile = mkdtempSync(join(tmpdir(), 'lattice-smoke-'));
let chrome;
let ws;
let nextId = 1;
const pending = new Map();
const consoleErrors = [];

function send(method, params = {}, sessionId) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

async function waitFor(predicate, description, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await evaluate(predicate);
    if (last) return last;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

let session;

async function evaluate(expression) {
  const result = await send(
    'Runtime.evaluate',
    { expression: `(() => { ${expression} })()`, returnByValue: true, awaitPromise: true },
    session,
  );
  if (result.exceptionDetails) {
    throw new Error(`Evaluate failed: ${result.exceptionDetails.exception?.description ?? 'unknown'}`);
  }
  return result.result.value;
}


const SET_VALUE = `
  const setValue = (selector, value) => {
    const el = document.querySelector(selector);
    if (el === null) throw new Error('No element for ' + selector);
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  };
`;

function setValue(selector, value) {
  return evaluate(`${SET_VALUE} return setValue(${JSON.stringify(selector)}, ${JSON.stringify(value)});`);
}

function clickText(selector, text) {
  return evaluate(`
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find((e) => e.textContent.trim().includes(${JSON.stringify(text)}));
    if (el === undefined) throw new Error('No ' + ${JSON.stringify(selector)} + ' containing ' + ${JSON.stringify(text)});
    el.click();
    return true;
  `);
}

const steps = [];
function check(name, ok, detail = '') {
  steps.push({ name, ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail && !ok ? ` — ${detail}` : ''}`);
}

async function main() {
  chrome = spawn(CHROME, [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--disable-gpu',
    '--window-size=1440,1000',
    'about:blank',
  ], { stdio: 'ignore' });

  // Wait for the debugging endpoint rather than sleeping a fixed amount.
  let version;
  for (let i = 0; i < 60; i++) {
    try {
      version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!version) throw new Error('Chrome did not expose a debugging port');

  ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      const waiting = pending.get(message.id);
      if (waiting === undefined) return;
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((a) => a.value ?? a.description).join(' '));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails.exception?.description ?? 'exception');
    }
  });

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  ({ sessionId: session } = await send('Target.attachToTarget', { targetId, flatten: true }));

  await send('Page.enable', {}, session);
  await send('Runtime.enable', {}, session);

  const appName = `Smoke ${Date.now()}`;

  // -- The app list -------------------------------------------------------

  await send('Page.navigate', { url: BASE }, session);
  // Wait for the control itself, not just the heading — the heading renders
  // before the list has loaded, and the form only appears afterwards.
  await waitFor(`return !!document.querySelector('input[name="label"]')`, 'the app list to render');
  check('app boots and renders the app list', true);

  // Create an app through the UI, not the API.
  await setValue('input[name="label"]', appName);
  await evaluate(`document.querySelector('button[type="submit"]').click(); return true;`);

  await waitFor(`return !!document.querySelector('.aside-head .name')`, 'the designer to open');
  const shownName = await evaluate(`return document.querySelector('.aside-head .name').textContent.trim()`);
  check('creating an app navigates into it', shownName === appName, `saw "${shownName}"`);

  const schemaName = await evaluate(`return document.querySelector('.aside-head .mono').textContent.trim()`);
  check('the app shows its Postgres schema', /^app_smoke_/.test(schemaName), schemaName);

  // -- The designer -------------------------------------------------------

  await setValue('input[name="tableLabel"]', 'Invoices');
  await evaluate(`
    const form = document.querySelector('form.new-table');
    form.querySelector('button').click();
    return true;
  `);

  await waitFor(`return !!document.querySelector('.panel h2')`, 'the table panel');
  check('creating a table renders its designer panel', true);

  const physical = await evaluate(`return document.querySelector('.panel .mono').textContent.trim()`);
  check('the table shows its qualified physical name', physical.includes('.invoices'), physical);

  // Add a field through the dialog.
  await evaluate(`
    [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Add field').click();
    return true;
  `);
  await waitFor(`return !!document.querySelector('#fd-label')`, 'the field dialog');
  check('the add-field dialog opens', true);

  await setValue('#fd-label', 'Reference');
  await evaluate(`
    [...document.querySelectorAll('.dialog footer button')].find((b) => b.textContent.includes('Create field')).click();
    return true;
  `);

  await waitFor(`return !!document.querySelector('tbody tr td strong')`, 'the field to appear');
  const fieldName = await evaluate(`return document.querySelector('tbody tr td strong').textContent.trim()`);
  check('adding a field lists it', fieldName === 'Reference', fieldName);

  const columnName = await evaluate(`
    return document.querySelector('tbody tr td.mono, tbody tr td:nth-child(3)').textContent.trim()
  `);
  check('the field shows its generated column name', columnName === 'reference', columnName);

  // -- Records ------------------------------------------------------------

  await evaluate(`
    [...document.querySelectorAll('a')].find((a) => a.textContent.includes('Open data')).click();
    return true;
  `);
  await waitFor(`return !!document.querySelector('.toolbar')`, 'the records page');
  check('the data view opens', true);

  await evaluate(`
    [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'New record').click();
    return true;
  `);
  await waitFor(`return !!document.querySelector('#rf-reference')`, 'the record form');
  check('the record form is generated from the schema', true);

  await setValue('#rf-reference', 'INV-001');
  await evaluate(`
    [...document.querySelectorAll('.dialog footer button')].find((b) => b.textContent.trim() === 'Create').click();
    return true;
  `);

  await waitFor(
    `return [...document.querySelectorAll('tbody td')].some((td) => td.textContent.trim() === 'INV-001')`,
    'the new record in the table',
  );
  check('saving a record shows it in the list', true);

  // -- The migration preview ---------------------------------------------

  await clickText('a', 'Design →');
  await waitFor(`return !!document.querySelector('.panel h2')`, 'the designer');

  // Add a currency field, put a fractional value in it, then convert it to a
  // whole number — the case the preview exists for.
  await clickText('button', 'Add field');
  await waitFor(`return !!document.querySelector('#fd-label')`, 'the field dialog');
  await setValue('#fd-label', 'Amount');
  await setValue('#fd-type', 'currency');
  await clickText('.dialog footer button', 'Create field');
  await waitFor(
    `return [...document.querySelectorAll('tbody td strong')].some((e) => e.textContent.trim() === 'Amount')`,
    'the currency field',
  );
  check('adding a typed field works', true);

  await clickText('a', 'Open data');
  await waitFor(`return !!document.querySelector('.toolbar')`, 'the records page');
  await clickText('button', 'Edit');
  await waitFor(`return !!document.querySelector('#rf-amount')`, 'the record form');
  await setValue('#rf-amount', '249.99');
  await clickText('.dialog footer button', 'Save');
  await waitFor(
    `return [...document.querySelectorAll('tbody td')].some((td) => td.textContent.trim() === '249.99')`,
    'the saved amount',
  );
  check('editing a record saves a typed value', true);

  await clickText('a', 'Design →');
  await waitFor(`return !!document.querySelector('.panel h2')`, 'the designer');
  await evaluate(`
    const row = [...document.querySelectorAll('tbody tr')]
      .find((tr) => tr.textContent.includes('Amount'));
    [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Edit').click();
    return true;
  `);
  await waitFor(`return !!document.querySelector('#fd-type')`, 'the edit dialog');
  await setValue('#fd-type', 'integer');

  await waitFor(`return !!document.querySelector('.preview pre.sql')`, 'the migration preview');
  const previewSql = await evaluate(`
    return [...document.querySelectorAll('.preview pre.sql')].map((p) => p.textContent).join(String.fromCharCode(10))
  `);
  check(
    'a type change previews the exact SQL, four-step and not ALTER TYPE',
    previewSql.includes('__lattice_tmp') && !previewSql.includes('ALTER COLUMN "amount" TYPE'),
    previewSql.slice(0, 120),
  );

  const warningText = await evaluate(`
    const el = document.querySelector('.callout.warn');
    return el === null ? '' : el.textContent.trim();
  `);
  check('a lossy conversion is warned about before it runs', warningText.includes('empties any value'), warningText);

  const destructiveButton = await evaluate(`
    return [...document.querySelectorAll('.dialog footer button')].some((b) => b.textContent.includes('destructive'))
  `);
  check('a destructive change needs an explicit second confirmation', destructiveButton);

  await clickText('.dialog footer button', 'destructive');
  await waitFor(
    `return [...document.querySelectorAll('tbody tr')].some((tr) => tr.textContent.includes('Amount') && tr.textContent.includes('Number'))`,
    'the field to become a number',
  );
  check('confirming applies the migration', true);

  await clickText('a', 'Open data');
  await waitFor(`return !!document.querySelector('.toolbar')`, 'the records page');
  await waitFor(
    `return [...document.querySelectorAll('tbody td')].some((td) => td.textContent.trim() === '250')`,
    'the migrated value',
  );
  check('existing data was migrated through the cast (249.99 to 250)', true);

  // -- The formula editor -------------------------------------------------

  await clickText('a', 'Design →');
  await waitFor(`return !!document.querySelector('.panel h2')`, 'the designer');
  await clickText('button', 'Add field');
  await waitFor(`return !!document.querySelector('#fd-label')`, 'the field dialog');
  await setValue('#fd-label', 'Doubled');
  await setValue('#fd-type', 'formula');
  await waitFor(`return !!document.querySelector('#fd-expression')`, 'the expression box');

  await setValue('#fd-expression', '{nope} * 2');
  await waitFor(`return !!document.querySelector('#fd-expression + .error, .field .error')`, 'the formula error');
  const formulaError = await evaluate(`
    const el = document.querySelector('.field .error');
    return el === null ? '' : el.textContent.trim();
  `);
  check('the formula editor rejects an unknown field as you type', formulaError.includes('nope'), formulaError);

  await setValue('#fd-expression', '{amount} * 2');
  await waitFor(
    `return [...document.querySelectorAll('.field .hint')].some((h) => h.textContent.includes('Reads: amount'))`,
    'the formula to validate',
  );
  check('a valid formula reports the fields it reads', true);

  await setValue('#fd-result', 'integer');
  await clickText('.dialog footer button', 'Create field');
  await waitFor(
    `return [...document.querySelectorAll('tbody td strong')].some((e) => e.textContent.trim() === 'Doubled')`,
    'the formula field',
  );
  check('creating a formula field works', true);

  await clickText('a', 'Open data');
  await waitFor(`return !!document.querySelector('.toolbar')`, 'the records page');
  await clickText('button', 'Edit');
  await waitFor(`return !!document.querySelector('#rf-amount')`, 'the record form');
  const computedDisabled = await evaluate(`
    const el = document.querySelector('#rf-doubled');
    return el !== null && el.disabled;
  `);
  check('a formula field renders as read-only in the form', computedDisabled);

  await setValue('#rf-amount', '21');
  await clickText('.dialog footer button', 'Save');
  await waitFor(
    `return [...document.querySelectorAll('tbody td')].some((td) => td.textContent.trim() === '42')`,
    'the recomputed formula',
  );
  check('saving recomputes the formula (21 to 42)', true);

  // -- Roles --------------------------------------------------------------

  await evaluate(`
    [...document.querySelectorAll('.nav-link')].find((a) => a.textContent.includes('Roles')).click();
    return true;
  `);
  await waitFor(`return !!document.querySelector('input[name="roleName"]')`, 'the roles page');
  check('the roles page renders', true);

  await setValue('input[name="roleName"]', 'Viewer');
  await evaluate(`
    [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Add role').click();
    return true;
  `);
  await waitFor(`return !!document.querySelector('.perm-table')`, 'the permission matrix');
  check('creating a role opens its permission matrix', true);

  const matrixHasTable = await evaluate(`
    return [...document.querySelectorAll('.perm-table td strong')].some((td) => td.textContent.trim() === 'Invoices')
  `);
  check('the matrix lists the app tables', matrixHasTable);

  const uncheckedByDefault = await evaluate(`
    return [...document.querySelectorAll('.perm-table input[type=checkbox]')].every((c) => !c.checked)
  `);
  check('a new role starts with no access to anything', uncheckedByDefault);

  // Grant read, then view the app as that role.
  await evaluate(`
    const boxes = [...document.querySelectorAll('.perm-table tbody tr:first-child input[type=checkbox]')];
    boxes[1].click();
    return true;
  `);
  await waitFor(
    `return [...document.querySelectorAll('.perm-table tbody tr:first-child input[type=checkbox]')][1].checked`,
    'the read grant to stick',
  );
  check('granting read persists', true);

  await evaluate(`
    const select = document.querySelector('.role-bar select');
    const option = [...select.options].find((o) => o.textContent.trim() === 'Viewer');
    select.value = option.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `);
  await waitFor(`return !!document.querySelector('.impersonating')`, 'the impersonation banner');
  check('switching role shows the impersonation banner', true);

  // -- Cleanup ------------------------------------------------------------

  await evaluate(`
    const match = location.pathname.match(/apps\\/([0-9a-f-]{36})/);
    return fetch('/api/apps/' + match[1], { method: 'DELETE' }).then(() => true);
  `);
  check('cleaned up the smoke app', true);

  const realErrors = consoleErrors.filter((e) => !/favicon/i.test(e));
  check('no uncaught errors in the console', realErrors.length === 0, realErrors.join(' | '));
}

main()
  .then(() => {
    const failed = steps.filter((s) => !s.ok);
    console.log(`\n${steps.length - failed.length}/${steps.length} UI checks passed`);
    process.exitCode = failed.length === 0 ? 0 : 1;
  })
  .catch((error) => {
    console.error('\nsmoke failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    try { ws?.close(); } catch {}
    chrome?.kill();
    // Chrome writes to its profile as it exits, so give it a moment before
    // removing the directory rather than racing it.
    setTimeout(() => {
      try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    }, 400);
  });
