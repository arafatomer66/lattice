# Lattice

A schema-driven CRUD builder on Postgres.

Define tables and fields through an API; Lattice generates **real Postgres tables**,
then serves CRUD over them, and will grow list/form rendering, formula fields, and
role plus field-level permissions.

It is the 80% of FileMaker that people actually use — without the scripting engine,
the drag-drop canvas, or offline sync, which are what sink most projects in this
category.

## Why real tables

Most tools in this space store user-defined data as EAV rows or one big JSONB blob.
Both are easier on day one and punish you from month two — every filter needs a
custom index, and every relation is enforced by the app rather than the database.

Lattice generates actual `CREATE TABLE` / `ALTER TABLE` DDL from its metadata, one
Postgres schema per app. You get real types, real indexes, real foreign keys, and a
database you can point a BI tool at directly. The cost is that schema changes need a
careful migration path — which is what most of the DDL layer is for.

Here is what a table designed through the API actually looks like in Postgres:

```
                       Table "app_demo_workshop.repair_jobs"
   Column    |           Type           | Nullable |      Default
-------------+--------------------------+----------+-------------------
 _id         | uuid                     | not null | gen_random_uuid()
 _created_at | timestamp with time zone | not null | now()
 _updated_at | timestamp with time zone | not null | now()
 _deleted_at | timestamp with time zone |          |
 _created_by | uuid                     |          |
 _updated_by | uuid                     |          |
 reference   | text                     | not null |
 customer    | uuid                     |          |
 status      | text                     |          | 'booked'::text
 tags        | text[]                   |          |
 quoted      | bigint                   |          |
Indexes:
    "pk_repair_jobs" PRIMARY KEY, btree (_id)
    "ix_repair_jobs__deleted_at" btree (_deleted_at)
    "ix_repair_jobs_customer" btree (customer)
    "uq_repair_jobs_reference" UNIQUE, btree (reference) WHERE _deleted_at IS NULL
Check constraints:
    "ck_repair_jobs_status" CHECK (status IS NULL OR (status = ANY (ARRAY['booked', 'in progress', 'done'])))
    "ck_repair_jobs_tags" CHECK (tags IS NULL OR tags <@ ARRAY['warranty', 'urgent'])
Foreign-key constraints:
    "fk_repair_jobs_customer" FOREIGN KEY (customer) REFERENCES app_demo_workshop.customers(_id) ON DELETE RESTRICT
```

## Status

**Phases 1 and 2 complete.** The API runs, and 306 tests cover it.

| Phase | What | State |
|---|---|---|
| 1 | Metadata model + DDL generator | done |
| 2 | Dynamic CRUD API | done |
| 3 | Schema designer UI | not started |
| 4 | List + form renderer | not started |
| 5 | Expression engine | not started |
| 6 | Roles + field-level permissions | not started |

What works today: create apps, tables and fields; 17 field types including relations
with real foreign keys; edit a field's type with the existing data migrated through a
whitelisted cast; full record CRUD with filtering, sorting, search, pagination and
soft delete plus restore; per-field validation errors; and a dry-run endpoint that
shows the exact SQL and the data-loss warnings before a risky change runs.

## Running it

```bash
cd api
npm install
npm run db:up        # Postgres 16 on port 5440
npm start            # API on http://localhost:4400
```

In a second terminal:

```bash
npm run demo         # builds a small app end to end and prints what happens
```

Tests:

```bash
npm test             # 257 unit tests, no database needed
npm run test:db      # 306 tests, adds integration against live Postgres
npm run typecheck
```

There is no build step. Node 24 executes the TypeScript directly.

## Stack

TypeScript (strict, ESM) on Node 24 · Express 5 · Postgres 16 · vitest ·
Angular from Phase 3.

## A tour of the code

```
api/src/
  metadata/     the catalog: what tables and fields exist
    types.ts      AppDef, TableDef, FieldDef, 17 field types
    bootstrap.ts  Lattice's own tables, hand-written
    store.ts      reading and writing them
  ddl/          metadata -> SQL. Pure, except for executor.ts
    identifiers.ts  the entire trust boundary for DDL injection
    type-map.ts     field type -> PG type, cast matrix, CHECK predicates
    plan.ts         ordered statements, warnings, reversibility
    generator.ts    one function per DDL operation
    diff.ts         which operations an edit implies, and in what order
    executor.ts     the only file here that touches a connection
  records/      CRUD over the generated tables
    values.ts     JSON -> bind values, with per-field errors
    query.ts      the query builder
    service.ts    plus translating PG constraint violations back to fields
  schema/       the designer's backend: catalog and DDL in one transaction
  http/         Express routes, thin by design
```

## Picking this up

`CLAUDE.md` at the repo root is the working handoff — the locked design decisions
with the reasoning behind each, current status, and what comes next. Read it before
changing anything in `api/src/ddl/`.
