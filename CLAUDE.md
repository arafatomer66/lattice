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
| API | NestJS + TypeScript (strict), ESM |
| DB | Postgres 16 |
| Tests | vitest |
| Web | Angular 20 (Phase 3+, not started) |

Node 24.18.0. Postgres runs in Docker on **port 5439**.

## Layout

```
lattice/
  docker-compose.yml        Postgres 16, port 5439
  api/
    src/
      metadata/types.ts     Metadata model: AppDef, TableDef, FieldDef, 17 field types
      ddl/
        identifiers.ts      Slugify, reserved words, collision suffixing, quoting
        type-map.ts         Field type -> PG type, cast matrix, CHECK predicates
        plan.ts             (not written) Statement + DdlPlan types
        generator.ts        (not written) The DDL operations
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

## Status

**Phase 1 in progress.** Done:

- `docker-compose.yml`
- `api/package.json`, `tsconfig.json` (strict + `noUncheckedIndexedAccess`), `vitest.config.ts`
- `api/src/metadata/types.ts`
- `api/src/ddl/identifiers.ts`
- `api/src/ddl/type-map.ts`

Not done, in order:

1. `src/ddl/plan.ts` — `Statement` / `DdlPlan` types (ordered statements, reversibility)
2. `src/ddl/generator.ts` — createSchema, createTable, dropTable, renameTable,
   addColumn, dropColumn, renameColumn, setNotNull/dropNotNull, setDefault,
   addUnique/dropUnique, addCheck/dropCheck, addForeignKey/dropForeignKey,
   changeType (the 4-step plan), createIndex
3. `src/ddl/generator.spec.ts` — unit tests on generated SQL strings
4. Integration test executing generated SQL against live Postgres
5. `npm install` — deps are declared but **not installed yet**
6. Root README, `git init`, public repo `arafatomer66/lattice`

## Phase roadmap

| Phase | What | Effort |
|---|---|---|
| 1 | Metadata model + DDL generator | 1 wk |
| 2 | Dynamic CRUD API — query builder over generated tables | 1 wk |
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
npm run db:up        # Postgres on 5439
npm test             # unit tests, no DB needed
npm run test:db      # includes integration tests against live Postgres
npm run typecheck
```

## Conventions

- Every identifier reaching SQL goes through `identifiers.ts`. No exceptions.
- DDL cannot bind parameters, so literals use `quoteLiteral`. Never template a
  raw string into SQL anywhere else.
- Generator functions return a `DdlPlan` (ordered statements) — they never execute.
  Execution and transaction control live in the caller, which keeps the whole
  generator pure and unit-testable without a database.
- Tests colocate as `*.spec.ts` next to the file under test.
