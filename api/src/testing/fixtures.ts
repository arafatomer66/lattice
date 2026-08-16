/** Builders for metadata objects, so tests only state the part they care about. */

import type { AppDef, FieldDef, FieldType, TableDef } from '../metadata/types.ts';

export function app(over: Partial<AppDef> = {}): AppDef {
  return { id: 'app1', label: 'Test App', schemaName: 'app_test', ...over };
}

export function field(over: Partial<FieldDef> & { physicalName: string; type: FieldType }): FieldDef {
  return {
    id: `fld_${over.physicalName}`,
    label: over.physicalName,
    required: false,
    unique: false,
    defaultValue: null,
    options: {},
    ...over,
  };
}

export function table(over: Partial<TableDef> & { physicalName: string }): TableDef {
  return {
    id: `tbl_${over.physicalName}`,
    appId: 'app1',
    label: over.physicalName,
    fields: [],
    ...over,
  };
}
