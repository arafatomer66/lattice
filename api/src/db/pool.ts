/**
 * The single place a Postgres connection is created.
 *
 * Everything downstream takes a `Queryable` rather than a `pg.Pool`, so the
 * same code runs against a pool, a pooled client, or an open transaction
 * without knowing which it has.
 */

import pg from 'pg';

export interface QueryResultLike<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row extends object = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResultLike<Row>>;
}

export const DEFAULT_DATABASE_URL = 'postgres://lattice:lattice@localhost:5440/lattice';

export function databaseUrl(): string {
  return process.env['LATTICE_DATABASE_URL'] ?? DEFAULT_DATABASE_URL;
}

/**
 * Postgres returns bigint as a string because it does not fit in a double.
 * Lattice's integer and autonumber fields are bigint, and every value the app
 * actually produces is far inside the safe range, so they are parsed back to
 * numbers here — once, centrally — rather than leaking strings into JSON
 * responses where the client would have to guess.
 */
function configureTypeParsers(): void {
  const INT8 = 20;
  const NUMERIC = 1700;
  pg.types.setTypeParser(INT8, (value: string) => {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value;
  });
  pg.types.setTypeParser(NUMERIC, (value: string) => Number(value));
}

configureTypeParsers();

let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  pool ??= new pg.Pool({ connectionString: databaseUrl(), max: 10 });
  return pool;
}

/**
 * The pool as a `Queryable`.
 *
 * `pg`'s own overloads insist on a mutable `any[]` for bind values, which
 * fights every `readonly unknown[]` the query builder produces. Narrowing to
 * the interface here keeps that annoyance in one place.
 */
export function getDb(): Queryable {
  return getPool() as unknown as Queryable;
}

export async function closePool(): Promise<void> {
  if (pool !== undefined) {
    const p = pool;
    pool = undefined;
    await p.end();
  }
}

/**
 * Run `fn` inside a transaction, rolling back on any throw.
 *
 * Postgres runs DDL transactionally, which is what makes the migration path
 * safe: a plan that fails halfway leaves the schema exactly as it was, and no
 * hand-written rollback has to be correct for that to hold.
 */
export async function withTransaction<T>(
  fn: (tx: Queryable) => Promise<T>,
  poolOverride?: pg.Pool,
): Promise<T> {
  const client = await (poolOverride ?? getPool()).connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client as unknown as Queryable);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
