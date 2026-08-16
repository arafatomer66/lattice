/**
 * Lattice's own tables — the catalog that every generated schema is built from.
 *
 * These are hand-written rather than generated, for the obvious reason: the
 * generator needs somewhere to read its input from before it can generate
 * anything. They live in a `lattice` schema so they can never collide with an
 * app schema, which is always `app_*`.
 */

import { withTransaction } from '../db/pool.ts';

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

  `CREATE TABLE IF NOT EXISTS ${CATALOG_SCHEMA}.roles (
     id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     app_id     uuid NOT NULL REFERENCES ${CATALOG_SCHEMA}.apps (id) ON DELETE CASCADE,
     name       text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     UNIQUE (app_id, name)
   )`,

  // One row per (role, table). No row means no access at all: a permission
  // model that defaults to "allow" is one forgotten row away from a leak.
  `CREATE TABLE IF NOT EXISTS ${CATALOG_SCHEMA}.table_permissions (
     id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     role_id    uuid NOT NULL REFERENCES ${CATALOG_SCHEMA}.roles (id) ON DELETE CASCADE,
     table_id   uuid NOT NULL REFERENCES ${CATALOG_SCHEMA}.tables (id) ON DELETE CASCADE,
     can_create boolean NOT NULL DEFAULT false,
     can_read   boolean NOT NULL DEFAULT false,
     can_update boolean NOT NULL DEFAULT false,
     can_delete boolean NOT NULL DEFAULT false,
     row_filter jsonb NOT NULL DEFAULT '[]'::jsonb,
     UNIQUE (role_id, table_id)
   )`,

  // Fields are the other way round: absent means writable, so adding a field
  // does not silently become invisible to every existing role.
  `CREATE TABLE IF NOT EXISTS ${CATALOG_SCHEMA}.field_permissions (
     id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
     role_id  uuid NOT NULL REFERENCES ${CATALOG_SCHEMA}.roles (id) ON DELETE CASCADE,
     field_id uuid NOT NULL REFERENCES ${CATALOG_SCHEMA}.fields (id) ON DELETE CASCADE,
     access   text NOT NULL CHECK (access IN ('hidden', 'read', 'write')),
     UNIQUE (role_id, field_id)
   )`,

  `CREATE INDEX IF NOT EXISTS ix_lattice_roles_app ON ${CATALOG_SCHEMA}.roles (app_id)`,
  `CREATE INDEX IF NOT EXISTS ix_lattice_table_perms_role ON ${CATALOG_SCHEMA}.table_permissions (role_id)`,
  `CREATE INDEX IF NOT EXISTS ix_lattice_field_perms_role ON ${CATALOG_SCHEMA}.field_permissions (role_id)`,
];

/**
 * An arbitrary but fixed key for the advisory lock below. Any constant works;
 * it only has to be the same in every process.
 */
const BOOTSTRAP_LOCK = 8_030_477;

/**
 * Idempotent: safe to run on every boot, and safe when two processes boot at
 * once.
 *
 * `CREATE TABLE IF NOT EXISTS` is not concurrency-safe on its own — two
 * sessions running it together race inside the catalog and one loses with
 * "duplicate key value violates unique constraint pg_type_typname_nsp_index".
 * The advisory lock serialises them. It is transaction-scoped, so it is
 * released on commit whether or not this succeeds.
 */
export async function bootstrapCatalog(): Promise<void> {
  await withTransaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [BOOTSTRAP_LOCK]);
    for (const sql of BOOTSTRAP) {
      await tx.query(sql);
    }
  });
}
