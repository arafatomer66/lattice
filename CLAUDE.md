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
| Web | Angular 22, standalone + signals, hand-written SCSS, no UI library |

Postgres runs in Docker on **port 5440**. The API listens on 4400, the UI on 4200.

Node 24.18.0.

**The API has no build step.** Node 24 executes its TypeScript directly, so relative
imports there name `.ts` files and `tsc` is only ever run as `--noEmit`. One
consequence worth knowing before editing `api/`: Node's strip-only mode rejects
TypeScript **parameter properties** (`constructor(readonly x: T)`) and enums, so
classes declare their fields explicitly. The web app builds normally through the
Angular CLI and has neither restriction.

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
      formula/              the expression engine
        ast.ts              node types, FormulaValue, FormulaError
        parser.ts           tokeniser + Pratt parser
        functions.ts        the library, and the coercion rules it follows
        evaluate.ts         evaluating against one row
        dependencies.ts     ordering, cycle detection, computing a whole row
      permissions/
        types.ts            the model, and why its two defaults are opposite
        store.ts            roles, table permissions, field access
        service.ts          resolving a principal, projecting a table to it
      schema/service.ts     the designer's backend
      http/
        app.ts              Express routes
        parse.ts            query-string parsing, principal resolution
      testing/              fixtures and DB helpers for tests
  web/
    scripts/smoke.mjs       drives the real UI in headless Chrome over CDP
    src/app/
      core/
        api.ts              typed client for the whole API
        models.ts           mirrors of the API shapes
        schema-store.ts     per-app schema + roles, provided by the shell
      pages/
        apps.page.ts        the app list
        app-shell.page.ts   sidebar, and the "viewing as" role switch
        designer.page.ts    tables and fields
        field-dialog.ts     the field editor, and the migration preview
        records.page.ts     the generated list, filters, sorting, paging
        record-dialog.ts    the generated form
        roles.page.ts       the permission matrix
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

**All six phases complete.**

- `npm test` — 415 unit tests, no database
- `npm run test:db` — 500 tests, adding live Postgres
- `cd web && npm run smoke` — 31 checks driving the real UI in headless Chrome

Both servers run: `api` on 4400, `web` on 4200 with a dev proxy. `npm run demo`
in `api/` drives the whole thing from the terminal instead.

| Phase | Where it lives |
|---|---|
| 1 Metadata + DDL generator | `api/src/metadata`, `api/src/ddl` |
| 2 Dynamic CRUD API | `api/src/records`, `api/src/schema`, `api/src/http` |
| 3 Schema designer UI | `web/src/app/pages/designer.page.ts`, `field-dialog.ts` |
| 4 List + form renderer | `web/src/app/pages/records.page.ts`, `record-dialog.ts` |
| 5 Expression engine | `api/src/formula` |
| 6 Roles + permissions | `api/src/permissions`, `web/src/app/pages/roles.page.ts` |

Worth picking up next, roughly in order of payoff:

1. **Authentication.** The only thing standing between this and being usable by
   more than one person. `Principal` in `api/src/permissions/types.ts` is the
   single seam — it is resolved from a header today, and real sign-in replaces
   that one function.
2. **Multiple named views per table**, with saved filters. The query builder
   already takes exactly the shape a saved view would store.
3. **CSV import and export.**
4. **The audit log with revert.** `Statement.undo` and `invert()` exist for it.
5. **File storage behind `attachment`.** It stores JSON metadata today and
   nothing puts a file anywhere.

Known gaps, deliberate:

- Adding a formula to a table that already has rows does not backfill them; the
  column fills in on each row's next write. Backfilling would mean running the
  expression over every row inside the migration, which is a different kind of
  operation from a DDL plan.
- No rate limiting, request logging or CORS config. None of it belongs before
  there is a deployment.
- The relation picker loads the first 200 related rows. Fine for the shape of app
  this builds; it needs a typeahead before it is not.

## Phase roadmap

| Phase | What | Effort |
|---|---|---|
| 1 | Metadata model + DDL generator | done |
| 2 | Dynamic CRUD API — query builder over generated tables | done |
| 3 | Schema designer UI | done |
| 4 | List + form renderer | done |
| 5 | Expression engine | done |
| 6 | Roles + field-level permissions | done |

All six are built. Phases 1–4 were the milestone that mattered: a working
internal-tool builder.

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

cd web
npm install
npm start            # UI on 4200, proxying /api to 4400
npm run build
npm run smoke        # drives the real UI in headless Chrome; both servers must be up
```

The smoke test needs Chrome at the usual macOS path and both servers running. It
covers what nothing else can: that the app boots in a browser, that the migration
preview shows real SQL before a destructive change, and that the formula editor
validates as you type.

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
| POST | `.../formula/check` | validate an expression, get the fields it reads |
| GET | `/formula/functions` | the function list, so the UI need not hard-code it |
| PATCH | `.../fields/:fieldId` | `?confirm=true` for destructive changes |
| DELETE | `.../fields/:fieldId` | |
| GET POST | `.../records` | list takes `filter` `sort` `limit` `offset` `search` `includeDeleted` |
| GET PATCH DELETE | `.../records/:id` | delete is soft |
| POST | `.../records/:id/restore` | |
| GET POST | `/apps/:appId/roles` | |
| DELETE | `/apps/:appId/roles/:roleId` | |
| GET | `/apps/:appId/roles/:roleId/permissions` | the whole matrix in one call |
| PUT | `/apps/:appId/roles/:roleId/tables/:tableId` | CRUD flags + `rowFilter` |
| PUT | `/apps/:appId/roles/:roleId/fields/:fieldId` | `hidden` / `read` / `write` |

Two headers, both placeholders for real authentication: `x-lattice-user` stamps
`_created_by` / `_updated_by`, and `x-lattice-role` acts as that role. Neither
present means administrator.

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
- The web app is standalone components and signals throughout — no NgModules, no
  RxJS beyond `firstValueFrom` in the API client, no UI library. Styles are one
  hand-written system in `styles.scss`; components add only layout of their own.
- `routerLink` paths are absolute. Relative ones broke the moment a route gained
  an optional segment, which is exactly the bug the browser smoke test caught.
