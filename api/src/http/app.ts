/**
 * The HTTP surface.
 *
 * Handlers stay thin on purpose: parse, call a service, serialise. Every rule
 * worth testing lives in the DDL, schema or record layers, which are reachable
 * without starting a server.
 */

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { getDb } from '../db/pool.ts';
import { LatticeError } from '../errors.ts';
import { DestructivePlanError, StatementFailedError } from '../ddl/executor.ts';
import { ValidationError } from '../records/values.ts';
import * as schema from '../schema/service.ts';
import * as records from '../records/service.ts';
import { parseActor, parseListQuery, requireBody } from './parse.ts';
import type { DdlPlan } from '../ddl/plan.ts';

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

  // -- Records ------------------------------------------------------------

  const recordBase = '/api/apps/:appId/tables/:tableId/records';

  server.get(recordBase, async (req, res) => {
    const query = parseListQuery(req.query as Record<string, unknown>);
    res.json(await records.listRecords(getDb(), req.params.appId, req.params.tableId, query));
  });

  server.post(recordBase, async (req, res) => {
    const body = requireBody(req.body);
    const actor = parseActor(req.get('x-lattice-user'));
    res.status(201).json(
      await records.createRecord(req.params.appId, req.params.tableId, body, actor),
    );
  });

  server.get(`${recordBase}/:id`, async (req, res) => {
    res.json(await records.getRecord(getDb(), req.params.appId, req.params.tableId, req.params.id));
  });

  server.patch(`${recordBase}/:id`, async (req, res) => {
    const body = requireBody(req.body);
    const actor = parseActor(req.get('x-lattice-user'));
    res.json(
      await records.updateRecord(req.params.appId, req.params.tableId, req.params.id, body, actor),
    );
  });

  server.delete(`${recordBase}/:id`, async (req, res) => {
    await records.deleteRecord(req.params.appId, req.params.tableId, req.params.id);
    res.status(204).end();
  });

  server.post(`${recordBase}/:id/restore`, async (req, res) => {
    res.json(await records.restoreRecord(req.params.appId, req.params.tableId, req.params.id));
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
