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

**All six phases complete.** 500 API tests and 31 browser checks.

| Phase | What | State |
|---|---|---|
| 1 | Metadata model + DDL generator | done |
| 2 | Dynamic CRUD API | done |
| 3 | Schema designer UI | done |
| 4 | List + form renderer | done |
| 5 | Expression engine | done |
| 6 | Roles + field-level permissions | done |

What it does:

- **Design a schema in the browser.** 17 field types, including relations that
  become real foreign keys. Renames are real `ALTER ... RENAME`, so the database
  stays readable from a BI tool.
- **Change a field's type with data already in it.** Never `ALTER COLUMN ... TYPE`
  — add a temp column, backfill through a whitelisted cast, drop, rename. The
  designer shows the exact SQL and any data-loss warning *before* it runs, and a
  destructive change needs a second, explicit confirmation.
- **Auto-generated list and form.** No per-table view definition: the inputs come
  from the field types, and adding a field adds a row to the form.
- **Formula fields.** ~35 functions, a dependency graph so a formula reading
  another evaluates second, and cycles caught when the field is defined. They are
  plain columns, so you can filter and sort on them.
- **Roles.** Per-table create/read/update/delete, per-field hidden/read/write, and
  row-level filters that apply to reads, updates and deletes alike. The UI can
  impersonate a role so you can check a setup without logging out.

## Running it

```bash
cd api
npm install
npm run db:up        # Postgres 16 on port 5440
npm start            # API on http://localhost:4400
```

Then, in a second terminal:

```bash
cd web
npm install
npm start            # UI on http://localhost:4200, proxied to the API
```

Or skip the UI and watch it work in the terminal:

```bash
cd api && npm run demo
```

Tests:

```bash
cd api
npm test             # 415 unit tests, no database needed
npm run test:db      # 500 tests, adds integration against live Postgres
npm run typecheck

cd ../web
npm run build
npm run smoke        # 31 checks driving the real UI in headless Chrome
```

The API has no build step — Node 24 executes the TypeScript directly.

## Stack

| Layer | Choice |
|---|---|
| API | TypeScript (strict, ESM) on Node 24, Express 5 |
| DB | Postgres 16 |
| Web | Angular 22, standalone components and signals, hand-written SCSS |
| Tests | vitest, plus a CDP-driven browser smoke test |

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
  formula/      the expression engine
    parser.ts     tokeniser and Pratt parser
    functions.ts  the function library and its coercion rules
    evaluate.ts   evaluating one expression against one row
    dependencies.ts  ordering, cycle detection, computing a whole row
  permissions/  roles, field access, row filters
  schema/       the designer's backend: catalog and DDL in one transaction
  http/         Express routes, thin by design

web/src/app/
  core/         API client, models, the per-app schema store
  pages/        app list, shell, designer, records, roles, and two dialogs
```

## Picking this up

`CLAUDE.md` at the repo root is the working handoff — the locked design decisions
with the reasoning behind each, current status, and what comes next. Read it before
changing anything in `api/src/ddl/`.
