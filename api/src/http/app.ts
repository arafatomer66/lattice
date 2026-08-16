/**
 * The HTTP surface.
 *
 * Handlers stay thin on purpose: parse, call a service, serialise. Every rule
 * worth testing lives in the DDL, schema or record layers, which are reachable
 * without starting a server.
 */

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { getDb } from '../db/pool.ts';
import { BadRequestError, ConflictError, LatticeError } from '../errors.ts';
import { DestructivePlanError, StatementFailedError } from '../ddl/executor.ts';
import { ValidationError } from '../records/values.ts';
import * as schema from '../schema/service.ts';
import * as records from '../records/service.ts';
import { parseActor, parseListQuery, parsePrincipal, requireBody } from './parse.ts';
import type { DdlPlan } from '../ddl/plan.ts';
import { FormulaError } from '../formula/ast.ts';
import { FUNCTION_NAMES } from '../formula/functions.ts';
import { validateExpression } from '../formula/dependencies.ts';
import * as permissions from '../permissions/service.ts';

/** Plans go over the wire without their undo SQL, which is internal. */
function planView(plan: DdlPlan) {
  return {
    statements: plan.statements.map((s) => ({
      sql: s.sql,
      description: s.description,
      destructive: s.destructive,
    })),
    warnings: plan.warnings,
    destructive: plan.statements.some((s) => s.destructive),
  };
}

export function createServer(): Express {
  const server = express();
  server.use(express.json({ limit: '1mb' }));

  server.get('/health', async (_req, res) => {
    await getDb().query('SELECT 1');
    res.json({ status: 'ok' });
  });

  // -- Apps ---------------------------------------------------------------

  server.get('/api/apps', async (_req, res) => {
    res.json({ apps: await schema.listApps(getDb()) });
  });

  server.post('/api/apps', async (req, res) => {
    const body = requireBody(req.body);
    res.status(201).json(await schema.createApp(String(body['label'] ?? '')));
  });

  server.get('/api/apps/:appId', async (req, res) => {
    res.json(await schema.getApp(getDb(), req.params.appId));
  });

  server.get('/api/apps/:appId/schema', async (req, res) => {
    res.json(await schema.getAppSchema(getDb(), req.params.appId));
  });

  server.delete('/api/apps/:appId', async (req, res) => {
    await schema.deleteApp(req.params.appId);
    res.status(204).end();
  });

  // -- Tables -------------------------------------------------------------

  server.post('/api/apps/:appId/tables', async (req, res) => {
    const body = requireBody(req.body);
    const table = await schema.createTable(req.params.appId, {
      label: String(body['label'] ?? ''),
      fields: (body['fields'] as schema.FieldSpec[] | undefined) ?? [],
    });
    res.status(201).json(table);
  });

  server.patch('/api/apps/:appId/tables/:tableId', async (req, res) => {
    const body = requireBody(req.body);
    res.json(
      await schema.renameTable(req.params.tableId, {
        ...(body['label'] === undefined ? {} : { label: String(body['label']) }),
        ...(body['physicalName'] === undefined ? {} : { physicalName: String(body['physicalName']) }),
      }),
    );
  });

  server.delete('/api/apps/:appId/tables/:tableId', async (req, res) => {
    await schema.deleteTable(req.params.tableId);
    res.status(204).end();
  });

  // -- Fields -------------------------------------------------------------

  server.post('/api/apps/:appId/tables/:tableId/fields', async (req, res) => {
    const body = requireBody(req.body) as unknown as schema.FieldSpec;
    res.status(201).json(await schema.addField(req.params.tableId, body));
  });

  /**
   * Dry run. The designer calls this before a risky edit so it can show what
   * would happen — which is why plan warnings exist at all.
   */
  server.post('/api/apps/:appId/tables/:tableId/fields/:fieldId/preview', async (req, res) => {
    const patch = requireBody(req.body) as unknown as schema.FieldPatch;
    const plan = await schema.previewFieldUpdate(
      getDb(),
      req.params.fieldId,
      req.params.tableId,
      patch,
    );
    res.json(planView(plan));
  });

  server.patch('/api/apps/:appId/tables/:tableId/fields/:fieldId', async (req, res) => {
    const patch = requireBody(req.body) as unknown as schema.FieldPatch;
    const result = await schema.updateFieldById(req.params.fieldId, req.params.tableId, patch, {
      allowDestructive: req.query['confirm'] === 'true',
    });
    res.json({ field: result.field, plan: planView(result.plan) });
  });

  server.delete('/api/apps/:appId/tables/:tableId/fields/:fieldId', async (req, res) => {
    await schema.deleteField(req.params.tableId, req.params.fieldId);
    res.status(204).end();
  });

  /**
   * Check a formula without saving it, so the designer can validate as the user
   * types. Returns the fields the expression reads, which is what draws the
   * "depends on" list.
   */
  server.post('/api/apps/:appId/tables/:tableId/formula/check', async (req, res) => {
    const body = requireBody(req.body);
    const { table } = await records.resolveTable(getDb(), req.params.appId, req.params.tableId);

    try {
      const { dependsOn } = validateExpression(String(body['expression'] ?? ''), table.fields);
      res.json({ valid: true, dependsOn });
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
      res.json({ valid: false, message: error.message, position: error.position });
    }
  });

  /** The function list, so the designer does not have to hard-code it. */
  server.get('/api/formula/functions', (_req, res) => {
    res.json({ functions: FUNCTION_NAMES });
  });

  // -- Roles and permissions ----------------------------------------------

  server.get('/api/apps/:appId/roles', async (req, res) => {
    await schema.getApp(getDb(), req.params.appId);
    res.json({ roles: await permissions.store.listRoles(getDb(), req.params.appId) });
  });

  server.post('/api/apps/:appId/roles', async (req, res) => {
    const body = requireBody(req.body);
    const name = String(body['name'] ?? '').trim();
    if (name === '') throw new BadRequestError('Role name is required');

    await schema.getApp(getDb(), req.params.appId);
    try {
      res.status(201).json(await permissions.store.insertRole(getDb(), req.params.appId, name));
    } catch (error) {
      // Role names are unique per app; a clash is the caller's to fix, not a fault.
      if ((error as { code?: string }).code === '23505') {
        throw new ConflictError(`A role called "${name}" already exists in this app`);
      }
      throw error;
    }
  });

  server.delete('/api/apps/:appId/roles/:roleId', async (req, res) => {
    await permissions.requireRole(getDb(), req.params.appId, req.params.roleId);
    await permissions.store.deleteRole(getDb(), req.params.roleId);
    res.status(204).end();
  });

  /** Everything a role may do, in one call — what the permissions matrix renders from. */
  server.get('/api/apps/:appId/roles/:roleId/permissions', async (req, res) => {
    const role = await permissions.requireRole(getDb(), req.params.appId, req.params.roleId);
    res.json({
      role,
      tables: await permissions.store.listTablePermissions(getDb(), role.id),
      fields: await permissions.store.listFieldPermissions(getDb(), role.id),
    });
  });

  server.put('/api/apps/:appId/roles/:roleId/tables/:tableId', async (req, res) => {
    const body = requireBody(req.body);
    const role = await permissions.requireRole(getDb(), req.params.appId, req.params.roleId);
    const { table } = await records.resolveTable(getDb(), req.params.appId, req.params.tableId);

    res.json(
      await permissions.store.upsertTablePermission(getDb(), role.id, {
        tableId: table.id,
        canCreate: body['canCreate'] === true,
        canRead: body['canRead'] === true,
        canUpdate: body['canUpdate'] === true,
        canDelete: body['canDelete'] === true,
        rowFilter: permissions.validateRowFilter(body['rowFilter'], table),
      }),
    );
  });

  server.put('/api/apps/:appId/roles/:roleId/fields/:fieldId', async (req, res) => {
    const body = requireBody(req.body);
    const role = await permissions.requireRole(getDb(), req.params.appId, req.params.roleId);
    const access = permissions.assertValidAccess(body['access']);

    await permissions.store.setFieldAccess(getDb(), role.id, req.params.fieldId, access);
    res.json({ fieldId: req.params.fieldId, access });
  });

  // -- Records ------------------------------------------------------------

  const recordBase = '/api/apps/:appId/tables/:tableId/records';

  server.get(recordBase, async (req, res) => {
    const query = parseListQuery(req.query as Record<string, unknown>);
    const principal = parsePrincipal(req.get('x-lattice-role'));
    res.json(await records.listRecords(getDb(), principal, req.params.appId, req.params.tableId, query));
  });

  server.post(recordBase, async (req, res) => {
    const body = requireBody(req.body);
    const actor = parseActor(req.get('x-lattice-user'));
    const principal = parsePrincipal(req.get('x-lattice-role'));
    res.status(201).json(
      await records.createRecord(principal, req.params.appId, req.params.tableId, body, actor),
    );
  });

  server.get(`${recordBase}/:id`, async (req, res) => {
    const principal = parsePrincipal(req.get('x-lattice-role'));
    res.json(
      await records.getRecord(getDb(), principal, req.params.appId, req.params.tableId, req.params.id),
    );
  });

  server.patch(`${recordBase}/:id`, async (req, res) => {
    const body = requireBody(req.body);
    const actor = parseActor(req.get('x-lattice-user'));
    const principal = parsePrincipal(req.get('x-lattice-role'));
    res.json(
      await records.updateRecord(principal, req.params.appId, req.params.tableId, req.params.id, body, actor),
    );
  });

  server.delete(`${recordBase}/:id`, async (req, res) => {
    const principal = parsePrincipal(req.get('x-lattice-role'));
    await records.deleteRecord(principal, req.params.appId, req.params.tableId, req.params.id);
    res.status(204).end();
  });

  server.post(`${recordBase}/:id/restore`, async (req, res) => {
    const principal = parsePrincipal(req.get('x-lattice-role'));
    res.json(
      await records.restoreRecord(principal, req.params.appId, req.params.tableId, req.params.id),
    );
  });

  server.use((_req, res) => {
    res.status(404).json({ error: { code: 'notFound', message: 'No such endpoint' } });
  });

  server.use(errorHandler);
  return server;
}

function errorHandler(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  if (error instanceof ValidationError) {
    res.status(422).json({
      error: { code: 'validationFailed', message: error.message, fields: error.errors },
    });
    return;
  }

  if (error instanceof DestructivePlanError) {
    // The change is legal, it just needs saying twice. 409 rather than 400,
    // because retrying with ?confirm=true is the documented next step.
    res.status(409).json({
      error: { code: 'confirmationRequired', message: error.message },
    });
    return;
  }

  if (error instanceof FormulaError) {
    res.status(422).json({
      error: { code: 'invalidFormula', message: error.message, position: error.position },
    });
    return;
  }

  if (error instanceof LatticeError) {
    res.status(error.status).json({ error: { code: error.code, message: error.message } });
    return;
  }

  if (error instanceof StatementFailedError) {
    res.status(400).json({ error: { code: 'migrationFailed', message: error.message } });
    return;
  }

  const message = error instanceof Error ? error.message : 'Unexpected error';
  console.error('[lattice] unhandled', error);
  res.status(500).json({ error: { code: 'internal', message } });
}
