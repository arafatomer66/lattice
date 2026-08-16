/**
 * Helpers for tests that need a real Postgres.
 *
 * They are skipped unless `LATTICE_TEST_DB` is set, so `npm test` stays fast
 * and needs nothing running; `npm run test:db` opts in.
 */

import { getDb, getPool, withTransaction, type Queryable } from '../db/pool.ts';
import { quoteIdent } from '../ddl/identifiers.ts';

export const DB_TESTS_ENABLED = process.env['LATTICE_TEST_DB'] === '1';

let counter = 0;

/** A schema name unique to this process, so parallel test files cannot collide. */
export function scratchSchema(prefix = 'it'): string {
  counter += 1;
  return `app_${prefix}_${process.pid}_${counter}`;
}

export async function dropSchemaIfExists(name: string): Promise<void> {
  await getDb().query(`DROP SCHEMA IF EXISTS ${quoteIdent(name)} CASCADE`);
}

/** Columns actually present in Postgres, for asserting against generated DDL. */
export async function describeColumns(
  schema: string,
  table: string,
): Promise<Record<string, { dataType: string; nullable: boolean; default: string | null }>> {
  const { rows } = await getDb().query<{
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position`,
    [schema, table],
  );

  return Object.fromEntries(
    rows.map((r) => [
      r.column_name,
      { dataType: r.data_type, nullable: r.is_nullable === 'YES', default: r.column_default },
    ]),
  );
}

export async function listIndexes(schema: string, table: string): Promise<string[]> {
  const { rows } = await getDb().query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname`,
    [schema, table],
  );
  return rows.map((r) => r.indexname);
}

export async function listConstraints(schema: string, table: string): Promise<string[]> {
  const { rows } = await getDb().query<{ conname: string }>(
    `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND t.relname = $2
      ORDER BY c.conname`,
    [schema, table],
  );
  return rows.map((r) => r.conname);
}

export { getDb, getPool, withTransaction, type Queryable };
