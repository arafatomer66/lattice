/**
 * Lattice's own tables — the catalog that every generated schema is built from.
 *
 * These are hand-written rather than generated, for the obvious reason: the
 * generator needs somewhere to read its input from before it can generate
 * anything. They live in a `lattice` schema so they can never collide with an
 * app schema, which is always `app_*`.
 */

import type { Queryable } from '../db/pool.ts';

export const CATALOG_SCHEMA = 'lattice';

const BOOTSTRAP: readonly string[] = [
  `CREATE SCHEMA IF NOT EXISTS ${CATALOG_SCHEMA}`,

  `CREATE TABLE IF NOT EXISTS ${CATALOG_SCHEMA}.apps (
     id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     label       text NOT NULL,
     schema_name text NOT NULL UNIQUE,
     created_at  timestamptz NOT NULL DEFAULT now()
   )`,

  `CREATE TABLE IF NOT EXISTS ${CATALOG_SCHEMA}.tables (
     id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     app_id        uuid NOT NULL REFERENCES ${CATALOG_SCHEMA}.apps (id) ON DELETE CASCADE,
     label         text NOT NULL,
     physical_name text NOT NULL,
     position      integer NOT NULL DEFAULT 0,
     created_at    timestamptz NOT NULL DEFAULT now(),
     UNIQUE (app_id, physical_name)
   )`,

  // "unique" is a reserved word, so the column is is_unique. Everything else
  // maps one-to-one onto FieldDef.
  `CREATE TABLE IF NOT EXISTS ${CATALOG_SCHEMA}.fields (
     id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     table_id      uuid NOT NULL REFERENCES ${CATALOG_SCHEMA}.tables (id) ON DELETE CASCADE,
     label         text NOT NULL,
     physical_name text NOT NULL,
     type          text NOT NULL,
     required      boolean NOT NULL DEFAULT false,
     is_unique     boolean NOT NULL DEFAULT false,
     default_value text,
     options       jsonb NOT NULL DEFAULT '{}'::jsonb,
     position      integer NOT NULL DEFAULT 0,
     created_at    timestamptz NOT NULL DEFAULT now(),
     UNIQUE (table_id, physical_name)
   )`,

  `CREATE INDEX IF NOT EXISTS ix_lattice_tables_app ON ${CATALOG_SCHEMA}.tables (app_id)`,
  `CREATE INDEX IF NOT EXISTS ix_lattice_fields_table ON ${CATALOG_SCHEMA}.fields (table_id)`,
];

/** Idempotent: safe to run on every boot. */
export async function bootstrapCatalog(db: Queryable): Promise<void> {
  for (const sql of BOOTSTRAP) {
    await db.query(sql);
  }
}
