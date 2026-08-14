# Lattice

A schema-driven CRUD builder on Postgres.

Define tables and fields in a UI; Lattice generates **real Postgres tables**, then
auto-generates list and form screens over them, computes formula fields, and enforces
role and field-level permissions.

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

## Status

**Phase 1 of 6, in progress** — metadata model and DDL generator.

| Phase | What | State |
|---|---|---|
| 1 | Metadata model + DDL generator | in progress |
| 2 | Dynamic CRUD API | — |
| 3 | Schema designer UI | — |
| 4 | List + form renderer | — |
| 5 | Expression engine | — |
| 6 | Roles + field-level permissions | — |

## Stack

NestJS + TypeScript (strict, ESM) · Postgres 16 · vitest · Angular 20 from Phase 3.

## Running it

```bash
cd api
npm install
npm run db:up        # Postgres 16 on port 5439
npm test             # unit tests, no database needed
npm run test:db      # adds integration tests against live Postgres
npm run typecheck
```

## Contributing / picking this up

`CLAUDE.md` at the repo root is the working handoff — current file-by-file status,
the locked design decisions and the reasoning behind each, and what comes next.
Read it before changing anything in `api/src/ddl/`.
