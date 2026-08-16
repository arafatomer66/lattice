/**
 * The schema designer's backend: every operation that changes what tables and
 * fields exist.
 *
 * The rule the whole file is built around: the catalog row and the physical
 * DDL are written in the same transaction. If the ALTER fails, the metadata
 * never claims the column exists; if the metadata write fails, the column is
 * rolled back with it. There is no reconciliation job, because there is never
 * anything to reconcile.
 */

import { withTransaction, type Queryable } from '../db/pool.ts';
import { BadRequestError, ConflictError, NotFoundError } from '../errors.ts';
import { allocateName, isSafeDefault, slugify } from '../ddl/identifiers.ts';
import { validateExpression } from '../formula/dependencies.ts';
import { planFieldChange } from '../ddl/diff.ts';
import { runPlan } from '../ddl/executor.ts';
import {
  addColumn,
  assertNotSystemColumn,
  createSchema,
  createTable as createTableDdl,
  dropColumn,
  dropSchema,
  dropTable as dropTableDdl,
  renameTable as renameTableDdl,
  type TableResolver,
} from '../ddl/generator.ts';
import { mergePlans, type DdlPlan } from '../ddl/plan.ts';
import { pgType } from '../ddl/type-map.ts';
import * as store from '../metadata/store.ts';
import {
  SYSTEM_COLUMNS,
  type AppDef,
  type FieldDef,
  type FieldOptions,
  type FieldType,
  type TableDef,
} from '../metadata/types.ts';

const FIELD_TYPES: ReadonlySet<string> = new Set<FieldType>([
  'text', 'longText', 'integer', 'decimal', 'currency', 'date', 'datetime',
  'boolean', 'select', 'multiSelect', 'email', 'url', 'phone', 'autonumber',
  'relation', 'attachment', 'formula',
]);

export interface FieldSpec {
  label: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  defaultValue?: string | null;
  options?: FieldOptions;
}

export interface FieldPatch {
  label?: string;
  /** Only set to rename the physical column. A label change alone leaves it alone. */
  physicalName?: string;
  type?: FieldType;
  required?: boolean;
  unique?: boolean;
  defaultValue?: string | null;
  options?: FieldOptions;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * A formula is checked against the fields it will live beside, not just its own
 * syntax — an expression referring to a column that is not there, or one that
 * closes a dependency cycle through another formula, is a definition-time
 * error. Catching it here means no row can ever hit it at save time.
 */
function validateFormula(
  spec: FieldSpec,
  physicalName: string,
  tableFields: readonly FieldDef[],
): void {
  const expression = spec.options?.expression;
  if (expression === undefined || expression.trim() === '') {
    throw new BadRequestError(`Formula field "${spec.label}" needs an expression`);
  }
  if (spec.options?.resultType === undefined) {
    throw new BadRequestError(`Formula field "${spec.label}" needs a result type`);
  }

  const self: FieldDef = {
    id: `pending_${physicalName}`,
    label: spec.label,
    physicalName,
    type: 'formula',
    required: false,
    unique: false,
    defaultValue: null,
    options: spec.options,
  };

  try {
    validateExpression(expression, [...tableFields.filter((f) => f.physicalName !== physicalName), self], self);
  } catch (error) {
    throw new BadRequestError(
      error instanceof Error ? error.message : `Invalid formula for "${spec.label}"`,
    );
  }
}

function validateSpec(
  spec: FieldSpec,
  siblingTables: readonly TableDef[],
  tableFields: readonly FieldDef[] = [],
): void {
  if (typeof spec.label !== 'string' || spec.label.trim() === '') {
    throw new BadRequestError('Field label is required');
  }
  if (!FIELD_TYPES.has(spec.type)) {
    throw new BadRequestError(`Unknown field type: ${String(spec.type)}`);
  }

  const options = spec.options ?? {};

  if (spec.type === 'relation') {
    if (options.relatedTableId === undefined) {
      throw new BadRequestError(`Relation field "${spec.label}" needs a relatedTableId`);
    }
    if (!siblingTables.some((t) => t.id === options.relatedTableId)) {
      throw new BadRequestError(
        `Relation field "${spec.label}" points at a table that is not in this app`,
      );
    }
    if (options.onDelete === 'setNull' && spec.required === true) {
      throw new BadRequestError(
        `Relation field "${spec.label}" cannot be required and null-on-delete at once`,
      );
    }
  }

  if (spec.type === 'select' || spec.type === 'multiSelect') {
    const choices = options.choices;
    if (choices !== undefined && (!Array.isArray(choices) || choices.some((c) => typeof c !== 'string'))) {
      throw new BadRequestError(`Choices for "${spec.label}" must be a list of text values`);
    }
  }

  if (spec.type === 'decimal') {
    const { precision, scale } = options;
    if (precision !== undefined && (precision < 1 || precision > 1000)) {
      throw new BadRequestError(`Precision for "${spec.label}" must be between 1 and 1000`);
    }
    if (scale !== undefined && (scale < 0 || scale > (precision ?? 18))) {
      throw new BadRequestError(`Scale for "${spec.label}" must be between 0 and its precision`);
    }
  }

  if (spec.defaultValue !== undefined && spec.defaultValue !== null && !isSafeDefault(spec.defaultValue)) {
    throw new BadRequestError(
      `Default for "${spec.label}" must be a literal value, not an expression`,
    );
  }

  // Uniqueness on an array or a JSON blob is technically possible and never
  // what anyone means, so it is refused rather than quietly ignored.
  if (spec.unique === true && (spec.type === 'multiSelect' || spec.type === 'attachment')) {
    throw new BadRequestError(`A ${spec.type} field cannot be unique`);
  }

  // A formula is written by the app on every save, so a NOT NULL on it would
  // fail whenever the expression legitimately produces a blank.
  if (spec.type === 'formula' && spec.required === true) {
    throw new BadRequestError(`Formula field "${spec.label}" cannot be required`);
  }
}

function toFieldDef(spec: FieldSpec, physicalName: string): Omit<FieldDef, 'id'> {
  return {
    label: spec.label.trim(),
    physicalName,
    type: spec.type,
    required: spec.required ?? false,
    unique: spec.unique ?? false,
    defaultValue: spec.defaultValue ?? null,
    options: spec.options ?? {},
  };
}

/** A FieldDef for a spec that has not been inserted yet, for validation only. */
function toFieldDefWithId(spec: FieldSpec, physicalName: string): FieldDef {
  return { id: `pending_${physicalName}`, ...toFieldDef(spec, physicalName) };
}

function resolverFor(tables: readonly TableDef[]): TableResolver {
  const byId = new Map(tables.map((t) => [t.id, t]));
  return (id) => byId.get(id);
}

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

export async function createApp(label: string): Promise<AppDef> {
  if (typeof label !== 'string' || label.trim() === '') {
    throw new BadRequestError('App label is required');
  }

  return withTransaction(async (tx) => {
    const taken = await store.takenSchemaNames(tx);
    const schemaName = allocateName(`app_${slugify(label)}`, taken);
    const app = await store.insertApp(tx, { label: label.trim(), schemaName });
    await runPlan(tx, createSchema(app));
    return app;
  });
}

export async function listApps(db: Queryable): Promise<AppDef[]> {
  return store.listApps(db);
}

export async function getApp(db: Queryable, appId: string): Promise<AppDef> {
  const app = await store.findApp(db, appId);
  if (app === null) throw new NotFoundError('App');
  return app;
}

export async function getAppSchema(
  db: Queryable,
  appId: string,
): Promise<{ app: AppDef; tables: TableDef[] }> {
  const app = await getApp(db, appId);
  return { app, tables: await store.listTables(db, appId) };
}

export async function deleteApp(appId: string): Promise<void> {
  await withTransaction(async (tx) => {
    const app = await getApp(tx, appId);
    await store.deleteApp(tx, appId);
    await runPlan(tx, dropSchema(app), { allowDestructive: true });
  });
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

export async function createTable(
  appId: string,
  input: { label: string; fields?: readonly FieldSpec[] },
): Promise<TableDef> {
  if (typeof input.label !== 'string' || input.label.trim() === '') {
    throw new BadRequestError('Table label is required');
  }

  return withTransaction(async (tx) => {
    const app = await getApp(tx, appId);
    const existing = await store.listTables(tx, appId);

    const physicalName = allocateName(
      input.label,
      existing.map((t) => t.physicalName),
    );

    const specs = input.fields ?? [];
    for (const spec of specs) validateSpec(spec, existing);

    const row = await store.insertTable(tx, { appId, label: input.label.trim(), physicalName });

    // System columns are taken from the start, so a field called "id" becomes
    // `id` and never collides with `_id`, and two fields called "Name" become
    // `name` and `name_2`.
    const taken: string[] = [...SYSTEM_COLUMNS];
    const allocated = specs.map((spec) => {
      const name = allocateName(spec.label, taken);
      assertNotSystemColumn(name);
      taken.push(name);
      return { spec, name };
    });

    // Formulas are checked once every name is allocated, because an expression
    // refers to the physical names of its neighbours.
    const draft = allocated.map(({ spec, name }) => toFieldDefWithId(spec, name));
    for (const { spec, name } of allocated) {
      if (spec.type === 'formula') validateFormula(spec, name, draft);
    }

    const fields: FieldDef[] = [];
    for (const { spec, name } of allocated) {
      fields.push(await store.insertField(tx, row.id, toFieldDef(spec, name)));
    }

    const table: TableDef = {
      id: row.id,
      appId,
      label: row.label,
      physicalName: row.physical_name,
      fields,
    };

    await runPlan(tx, createTableDdl(app, table, resolverFor([...existing, table])));
    return table;
  });
}

export async function renameTable(
  tableId: string,
  input: { label?: string; physicalName?: string },
): Promise<TableDef> {
  return withTransaction(async (tx) => {
    const table = await requireTable(tx, tableId);
    const app = await getApp(tx, table.appId);

    const label = input.label?.trim() ?? table.label;
    if (label === '') throw new BadRequestError('Table label cannot be empty');

    let physicalName = table.physicalName;
    if (input.physicalName !== undefined && input.physicalName !== table.physicalName) {
      const siblings = (await store.listTables(tx, table.appId)).filter((t) => t.id !== tableId);
      physicalName = allocateName(input.physicalName, siblings.map((t) => t.physicalName));
      await runPlan(tx, renameTableDdl(app, table, physicalName));
    }

    await store.renameTableRow(tx, tableId, label, physicalName);
    return { ...table, label, physicalName };
  });
}

export async function deleteTable(tableId: string): Promise<void> {
  await withTransaction(async (tx) => {
    const table = await requireTable(tx, tableId);
    const app = await getApp(tx, table.appId);

    const incoming = await store.relationsTo(tx, tableId);
    if (incoming.length > 0) {
      throw new ConflictError(
        `"${table.label}" is still referenced by: ${incoming.map((f) => f.label).join(', ')}. ` +
          `Remove those relation fields first.`,
      );
    }

    await store.deleteTable(tx, tableId);
    await runPlan(tx, dropTableDdl(app, table), { allowDestructive: true });
  });
}

async function requireTable(db: Queryable, tableId: string): Promise<TableDef> {
  const table = await store.findTable(db, tableId);
  if (table === null) throw new NotFoundError('Table');
  return table;
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

export async function addField(tableId: string, spec: FieldSpec): Promise<FieldDef> {
  return withTransaction(async (tx) => {
    const table = await requireTable(tx, tableId);
    const app = await getApp(tx, table.appId);
    const siblings = await store.listTables(tx, table.appId);

    validateSpec(spec, siblings, table.fields);

    const taken = [...SYSTEM_COLUMNS, ...table.fields.map((f) => f.physicalName)];
    const physicalName = allocateName(spec.label, taken);
    assertNotSystemColumn(physicalName);

    if (spec.type === 'formula') {
      validateFormula(spec, physicalName, [...table.fields, toFieldDefWithId(spec, physicalName)]);
    }

    const field = await store.insertField(tx, tableId, toFieldDef(spec, physicalName));
    await runPlan(tx, addColumn(app, table, field, resolverFor(siblings)));
    return field;
  });
}

export interface FieldUpdateResult {
  readonly field: FieldDef;
  readonly plan: DdlPlan;
}

export async function updateFieldById(
  fieldId: string,
  tableId: string,
  patch: FieldPatch,
  options: { allowDestructive?: boolean } = {},
): Promise<FieldUpdateResult> {
  return withTransaction(async (tx) => {
    const table = await requireTable(tx, tableId);
    const app = await getApp(tx, table.appId);
    const siblings = await store.listTables(tx, table.appId);

    const current = table.fields.find((f) => f.id === fieldId);
    if (current === undefined) throw new NotFoundError('Field');

    let physicalName = current.physicalName;
    if (patch.physicalName !== undefined && patch.physicalName !== current.physicalName) {
      const taken = [
        ...SYSTEM_COLUMNS,
        ...table.fields.filter((f) => f.id !== fieldId).map((f) => f.physicalName),
      ];
      physicalName = allocateName(patch.physicalName, taken);
      assertNotSystemColumn(physicalName);
    }

    const next: FieldDef = {
      ...current,
      physicalName,
      label: patch.label?.trim() ?? current.label,
      type: patch.type ?? current.type,
      required: patch.required ?? current.required,
      unique: patch.unique ?? current.unique,
      defaultValue: patch.defaultValue === undefined ? current.defaultValue : patch.defaultValue,
      options: patch.options ?? current.options,
    };

    validateSpec(
      {
        label: next.label,
        type: next.type,
        required: next.required,
        unique: next.unique,
        defaultValue: next.defaultValue,
        options: next.options,
      },
      siblings,
      table.fields,
    );

    if (next.type === 'formula') {
      validateFormula(
        {
          label: next.label,
          type: 'formula',
          options: next.options,
        },
        next.physicalName,
        [...table.fields.filter((f) => f.id !== fieldId), next],
      );
    }

    // Identity columns cannot be backfilled from another column's values, and
    // turning an existing column into one would renumber every row.
    if (next.type === 'autonumber' && current.type !== 'autonumber') {
      throw new BadRequestError('An existing field cannot be turned into an autonumber');
    }

    const plan = planFieldChange(app, table, current, next, resolverFor(siblings));
    await store.updateField(tx, next);
    await runPlan(tx, plan, { allowDestructive: options.allowDestructive ?? false });

    return { field: next, plan };
  });
}

/**
 * The plan a field edit would run, without running it.
 *
 * The designer UI calls this to show "this will empty 3 values" before the user
 * commits, which is the entire reason warnings are carried on the plan.
 */
export async function previewFieldUpdate(
  db: Queryable,
  fieldId: string,
  tableId: string,
  patch: FieldPatch,
): Promise<DdlPlan> {
  const table = await requireTable(db, tableId);
  const app = await getApp(db, table.appId);
  const siblings = await store.listTables(db, table.appId);

  const current = table.fields.find((f) => f.id === fieldId);
  if (current === undefined) throw new NotFoundError('Field');

  const next: FieldDef = {
    ...current,
    physicalName: patch.physicalName ?? current.physicalName,
    label: patch.label?.trim() ?? current.label,
    type: patch.type ?? current.type,
    required: patch.required ?? current.required,
    unique: patch.unique ?? current.unique,
    defaultValue: patch.defaultValue === undefined ? current.defaultValue : patch.defaultValue,
    options: patch.options ?? current.options,
  };

  return planFieldChange(app, table, current, next, resolverFor(siblings));
}

export async function deleteField(tableId: string, fieldId: string): Promise<void> {
  await withTransaction(async (tx) => {
    const table = await requireTable(tx, tableId);
    const app = await getApp(tx, table.appId);

    const field = table.fields.find((f) => f.id === fieldId);
    if (field === undefined) throw new NotFoundError('Field');

    await store.deleteField(tx, fieldId);
    await runPlan(tx, dropColumn(app, table, field), { allowDestructive: true });
  });
}

/** Exposed for the designer, which shows the physical type next to each field. */
export function physicalTypeOf(field: FieldDef): string {
  return pgType(field);
}

export { mergePlans };
