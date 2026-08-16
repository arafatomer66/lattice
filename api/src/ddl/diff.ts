/**
 * Turns "here is the field before, here is the field after" into a plan.
 *
 * The generator knows how to perform one operation. This file decides which
 * operations an edit actually implies, and in what order — rename before
 * anything that names the column, type change before the constraints that
 * depend on the type, drops before adds.
 *
 * Pure, like the rest of the layer, so every edit path is testable without a
 * database.
 */

import type { AppDef, FieldDef, TableDef } from '../metadata/types.ts';
import {
  addCheck,
  addForeignKey,
  addUnique,
  changeType,
  dropCheck,
  dropForeignKey,
  dropNotNull,
  dropUnique,
  renameColumn,
  renameTable,
  setDefault,
  setNotNull,
  type TableResolver,
} from './generator.ts';
import { EMPTY_PLAN, mergePlans, type DdlPlan } from './plan.ts';
import { checkPredicate, pgType } from './type-map.ts';

/** True when the change requires physically rebuilding the column. */
export function needsTypeChange(from: FieldDef, to: FieldDef): boolean {
  return from.type !== to.type || pgType(from) !== pgType(to);
}

function relationChanged(from: FieldDef, to: FieldDef): boolean {
  return (
    from.options.relatedTableId !== to.options.relatedTableId ||
    (from.options.onDelete ?? 'restrict') !== (to.options.onDelete ?? 'restrict')
  );
}

export function planFieldChange(
  app: AppDef,
  table: TableDef,
  from: FieldDef,
  to: FieldDef,
  resolve?: TableResolver,
): DdlPlan {
  const rename =
    from.physicalName === to.physicalName ? EMPTY_PLAN : renameColumn(app, table, from, to.physicalName);

  // Everything after the rename refers to the column by its new name.
  const before: FieldDef = { ...from, physicalName: to.physicalName };

  if (needsTypeChange(before, to)) {
    // changeType drops and recreates the column, which takes every constraint,
    // default and index with it — and puts back exactly what `to` asks for.
    return mergePlans(rename, changeType(app, table, before, to));
  }

  const defaultChanged = before.defaultValue !== to.defaultValue;
  const requiredChanged = before.required !== to.required;
  const uniqueChanged = before.unique !== to.unique;

  const beforeCheck = checkPredicate(before, to.physicalName);
  const afterCheck = checkPredicate(to, to.physicalName);
  const checkChanged = beforeCheck !== afterCheck;

  const isRelation = to.type === 'relation';
  const fkChanged = isRelation && relationChanged(before, to);

  return mergePlans(
    rename,
    defaultChanged ? setDefault(app, table, before, to.defaultValue) : EMPTY_PLAN,
    // Loosen before tightening: a plan that drops NOT NULL and adds a CHECK in
    // the other order can fail on rows it was about to make legal.
    requiredChanged && !to.required ? dropNotNull(app, table, to) : EMPTY_PLAN,
    checkChanged && beforeCheck !== null ? dropCheck(app, table, before) : EMPTY_PLAN,
    uniqueChanged && !to.unique ? dropUnique(app, table, before) : EMPTY_PLAN,
    fkChanged ? dropForeignKey(app, table, before) : EMPTY_PLAN,
    requiredChanged && to.required ? setNotNull(app, table, to) : EMPTY_PLAN,
    checkChanged && afterCheck !== null ? addCheck(app, table, to) : EMPTY_PLAN,
    uniqueChanged && to.unique ? addUnique(app, table, to) : EMPTY_PLAN,
    fkChanged ? addForeignKey(app, table, to, resolve) : EMPTY_PLAN,
  );
}

export function planTableChange(app: AppDef, from: TableDef, to: TableDef): DdlPlan {
  return from.physicalName === to.physicalName
    ? EMPTY_PLAN
    : renameTable(app, from, to.physicalName);
}
