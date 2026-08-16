# Lattice

A schema-driven CRUD builder on Postgres. Users define tables and fields in a UI;
Lattice generates real Postgres tables, auto-generates list/form screens, computes
formula fields, and enforces role + field-level permissions.

It is **the 80% of FileMaker that people actually use**, deliberately scoped down.

## What this is not

- **Not a FileMaker clone.** No scripting engine, no drag-drop canvas, no offline
  sync. Those are what kill every project in this category. See "Out of scope".
- **Not the foundation for a real ERP.** Lattice covers roughly the master-data and
  admin-CRUD layer — and none of what actually makes an ERP: order state machines,
  third-party logistics integrations, multi-channel order ingestion, cost
  calculation, reporting. An ERP gets built directly as an ERP. Building a
  low-code platform and then building the app on top of it is how a 12-month
  project becomes 30. Lattice is evening work and stays its own repo.

## Stack

| Layer | Choice |
|---|---|
| API | Express 5 + TypeScript (strict), ESM |
| DB | Postgres 16 |
| Tests | vitest |
| Web | Angular (Phase 3+, not started) |

Node 24.18.0. Postgres runs in Docker on **port 5440**.

**No build step.** Node 24 executes TypeScript directly, so relative imports name
`.ts` files and `tsc` is only ever run as `--noEmit`. Two consequences worth knowing
before editing: Node's strip-only mode rejects TypeScript **parameter properties**
(`constructor(readonly x: T)`) and enums, so classes declare their fields explicitly.

Express rather than NestJS, which the first draft of this file assumed. NestJS wants
decorators and an emit step, both of which fight the no-build setup, and the HTTP
layer here is thin enough that a framework would only add indirection.

## Layout

```
lattice/
  docker-compose.yml        Postgres 16, port 5440
  api/
    scripts/demo.ts         builds an app end to end against a running API
    src/
      main.ts               entry point
      errors.ts             errors that carry their HTTP status
      metadata/
        types.ts            AppDef, TableDef, FieldDef, 17 field types
        bootstrap.ts        Lattice's own catalog tables, hand-written
        store.ts            catalog reads and writes
      ddl/                  metadata -> SQL. Pure, except executor.ts
        identifiers.ts      slugify, reserved words, quoting, constraint names,
                            default-literal allowlist. The whole trust boundary.
        type-map.ts         field type -> PG type, cast matrix, CHECK predicates
        plan.ts             Statement + DdlPlan, warnings, invert()
        generator.ts        one function per DDL operation
        diff.ts             which operations an edit implies, and in what order
        executor.ts         runs a plan in a transaction. Only file here with a
                            connection.
      records/
        values.ts           JSON -> bind values, per-field errors
        query.ts            the query builder
        service.ts          CRUD, plus PG constraint violations -> field messages
      schema/service.ts     the designer's backend
      http/
        app.ts              Express routes
        parse.ts            query-string parsing
      testing/              fixtures and DB helpers for tests
```

## Locked design decisions

1. **Real generated Postgres tables**, not EAV and not a JSONB blob. Runtime
   `CREATE TABLE` / `ALTER TABLE` driven by metadata. Buys real types, real indexes,
   real FKs, trivial export. Costs a careful migration path.
2. **One Postgres schema per app** (`app_<id>`). Clean isolation, clean drop, and
   table names inside stay readable.
3. **Readable physical column names**, not opaque `f_123`. Renames issue a real
   `ALTER TABLE ... RENAME COLUMN` — that is metadata-only in Postgres, so it is
   cheap and safe. Keeps the DB usable from BI tools directly.
4. **Type changes never use in-place `ALTER TYPE`.** Four steps: add temp column →
   backfill with a cast expression → drop old → rename temp.
5. **Casts are whitelisted, not guessed.** Any conversion not in the matrix is
   refused. A silent `text -> integer` that nulls half a column is the exact data
   loss this layer exists to prevent. Lossy casts are flagged so the UI can warn.
6. **`select` is `text` + CHECK, not a native enum.** Users add dropdown choices
   constantly and altering a PG enum is a schema change.
7. **`quoteIdent` rejects rather than escapes.** A name failing the safe-identifier
   regex means raw user input reached the SQL layer — that is a bug, fail loudly.
8. **Formula fields are plain columns written by the app on save**, not PG
   `GENERATED ALWAYS AS`. Generated columns cannot reference other tables and are
   painful to change.
9. **Uniqueness is a partial index, not a UNIQUE constraint.** Rows are
   soft-deleted, and a plain unique constraint keeps a deleted row's value
   reserved forever — delete `ACME-001`, try to re-add it, get a duplicate-key
   error on a record the user cannot even see. Every unique index carries
   `WHERE _deleted_at IS NULL`.
10. **Autonumber is an identity column**, not a serial. The sequence is owned by
    the column, so dropping the column cleans up after itself. A column cannot
    have both an identity and a default, so a default on an autonumber field is
    ignored deliberately.
11. **Constraint names are deterministic** — `<kind>_<table>_<column>` — so a
    later drop finds what an earlier add created without querying `pg_catalog`.
    Names that would exceed 63 bytes are truncated with a hash appended rather
    than truncated blindly, because Postgres silently collapses over-long names
    onto each other.
12. **Defaults are re-validated at the SQL boundary.** `FieldDef.defaultValue` is
    documented as pre-validated, but `assertSafeDefault` checks it again against
    an allowlist of literal forms and nullary functions. Same reasoning as
    `quoteIdent`: this is the last point before it becomes executable SQL.
13. **Catalog row and physical DDL are written in one transaction.** Postgres
    rolls DDL back like anything else, so a failed `ALTER` leaves metadata that
    never claimed the column existed. There is no reconciliation job because
    there is never anything to reconcile — which is also why `invert()` exists
    for previews rather than for recovery.
14. **Destructive plans need an explicit opt-in.** `runPlan` refuses anything
    marked destructive unless `allowDestructive` is set; the API surfaces that as
    a 409 and a `?confirm=true` retry. The preview endpoint returns the exact SQL
    and the warnings first.
15. **Postgres is the enforcer, the app is the translator.** Uniqueness, choices
    and relations cannot be checked in the app without a race, so the record
    service catches `23505` / `23514` / `23503` / `23502` and turns them back into
    messages naming the field the user was editing.

## Status

**Phases 1 and 2 complete.** `npm run test:db` is 306 tests green; `npm test` is 257
without a database. `npm start` serves the API on 4400 and `npm run demo` drives the
whole thing end to end.

Phase 1 — metadata model and DDL generator — done, including `plan.ts`, `diff.ts`,
`generator.ts`, `executor.ts`, and integration tests that execute the generated SQL
against live Postgres and assert on `information_schema`.

Phase 2 — dynamic CRUD API — done: catalog tables, schema service, query builder,
record service, Express routes, and an end-to-end HTTP suite.

Next, in order:

1. **Phase 3, schema designer UI** — Angular over the endpoints that already exist.
   The preview endpoint (`POST .../fields/:id/preview`) is the interesting one: it
   returns the SQL and the warnings so the designer can show them before committing.
2. **Phase 4, list + form renderer** — driven by `GET /api/apps/:id/schema`.
3. Multiple named views per table, and saved filters. The query builder already
   takes the shape a saved view would store.
4. CSV import/export, and the audit log with revert. `Statement.undo` and `invert()`
   were built with revert in mind.

Known gaps, deliberate:

- No authentication. `_created_by` / `_updated_by` come from an `x-lattice-user`
  header, validated as a UUID and otherwise treated as anonymous. Phase 6.
- `formula` fields map to a physical column and validate as read-only, but nothing
  computes them yet. That is Phase 5.
- `attachment` stores JSON metadata; there is no file storage behind it.
- No rate limiting or request logging. Neither belongs before there is a deployment.

## Phase roadmap

| Phase | What | Effort |
|---|---|---|
| 1 | Metadata model + DDL generator | done |
| 2 | Dynamic CRUD API — query builder over generated tables | done |
| 3 | Schema designer UI | 1.5 wk |
| 4 | List + form renderer | 1.5 wk |
| 5 | Expression engine | 2 wk |
| 6 | Roles + field-level permissions | 1 wk |

Phases 1–4 alone give a working internal-tool builder. That is the real milestone.

## V1 feature scope

**In:** schema designer (17 field types incl. relation, lookup, formula) · auto-generated
list + form · multiple named views per table · related-records panel (portals) ·
formula fields with ~24 functions and a per-row dependency graph · validation
(field + record rules) · roles with per-table CRUD, per-field masking, row-level
filters · CSV import/export · auto-generated REST API per table + OpenAPI · audit
log with revert · attachments · soft delete + restore · saved filters

**Out of scope for V1:** scripting/automation engine, drag-drop canvas, offline sync,
record locking, cross-table aggregates beyond one hop, webhooks, Kanban/calendar
views, SSO, plugins, mobile.

The two that matter most and are still deliberately excluded: **scripting/automation**
(genuinely a second product; formula fields cover ~70% of what people reach for
scripts to do) and **offline sync** (conflict resolution on reconnect is a research
problem, not a sprint).

## Commands

```bash
cd api
npm install
npm run db:up        # Postgres on 5440
npm start            # API on 4400
npm run dev          # same, with --watch
npm run demo         # end-to-end walkthrough against a running API
npm test             # unit tests, no DB needed
npm run test:db      # includes integration tests against live Postgres
npm run typecheck
npm run db:reset     # drop the volume and start clean
```

## API

Everything is under `/api`. `:appId` and `:tableId` are always both present, so a
table id from another app 404s rather than leaking.

| Method | Path | Notes |
|---|---|---|
| GET | `/health` | |
| GET POST | `/apps` | |
| GET DELETE | `/apps/:appId` | delete drops the Postgres schema too |
| GET | `/apps/:appId/schema` | app + tables + fields; what the UI renders from |
| POST | `/apps/:appId/tables` | `{label, fields[]}` |
| PATCH DELETE | `/apps/:appId/tables/:tableId` | patch takes `label`, `physicalName` |
| POST | `/apps/:appId/tables/:tableId/fields` | |
| POST | `.../fields/:fieldId/preview` | dry run: SQL + warnings, changes nothing |
| PATCH | `.../fields/:fieldId` | `?confirm=true` for destructive changes |
| DELETE | `.../fields/:fieldId` | |
| GET POST | `.../records` | list takes `filter` `sort` `limit` `offset` `search` `includeDeleted` |
| GET PATCH DELETE | `.../records/:id` | delete is soft |
| POST | `.../records/:id/restore` | |

`filter` is URL-encoded JSON: `[{"field":"status","op":"eq","value":"draft"}]`.
Operators: `eq neq gt gte lt lte contains startsWith endsWith in notIn isEmpty
isNotEmpty`. `sort` is the compact `name:asc,total:desc`.

Errors are `{error: {code, message}}`, plus `fields[]` on a 422. Statuses: 400 bad
request, 404 not found, 409 conflict or confirmation required, 422 validation.

## Conventions

- Every identifier reaching SQL goes through `identifiers.ts`. No exceptions.
- DDL cannot bind parameters, so literals use `quoteLiteral`. Never template a
  raw string into SQL anywhere else.
- Generator functions return a `DdlPlan` (ordered statements) — they never execute.
  Execution and transaction control live in the caller, which keeps the whole
  generator pure and unit-testable without a database.
- Tests colocate as `*.spec.ts` next to the file under test. Ones needing a live
  database are `*.integration.spec.ts` and guard on `DB_TESTS_ENABLED`, so a bare
  `npm test` never needs Postgres running.
- Relative imports name `.ts` files, because Node runs the TypeScript directly and
  does not rewrite `.js` specifiers back.
- No parameter properties in constructors — Node's strip-only mode rejects them.
- Values reaching Postgres are bind parameters, always. `quoteLiteral` exists only
  for DDL, which cannot bind.
