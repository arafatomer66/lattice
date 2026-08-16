/** Mirrors of the API's shapes. Kept by hand — the API is small and stable. */

export type FieldType =
  | 'text' | 'longText' | 'integer' | 'decimal' | 'currency' | 'date' | 'datetime'
  | 'boolean' | 'select' | 'multiSelect' | 'email' | 'url' | 'phone' | 'autonumber'
  | 'relation' | 'attachment' | 'formula';

/** Types the user cannot type into: the app writes them. */
export const READ_ONLY_TYPES: readonly FieldType[] = ['autonumber', 'formula'];

export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  text: 'Text',
  longText: 'Long text',
  integer: 'Number',
  decimal: 'Decimal',
  currency: 'Currency',
  date: 'Date',
  datetime: 'Date and time',
  boolean: 'Checkbox',
  select: 'Single select',
  multiSelect: 'Multi select',
  email: 'Email',
  url: 'URL',
  phone: 'Phone',
  autonumber: 'Auto number',
  relation: 'Link to table',
  attachment: 'Attachment',
  formula: 'Formula',
};

export interface FieldOptions {
  precision?: number;
  scale?: number;
  choices?: string[];
  relatedTableId?: string;
  onDelete?: 'restrict' | 'setNull' | 'cascade';
  resultType?: FieldType;
  expression?: string;
}

export interface FieldDef {
  id: string;
  label: string;
  physicalName: string;
  type: FieldType;
  required: boolean;
  unique: boolean;
  defaultValue: string | null;
  options: FieldOptions;
}

export interface TableDef {
  id: string;
  appId: string;
  label: string;
  physicalName: string;
  fields: FieldDef[];
}

export interface AppDef {
  id: string;
  label: string;
  schemaName: string;
}

export interface AppSchema {
  app: AppDef;
  tables: TableDef[];
}

export interface FieldSpec {
  label: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  defaultValue?: string | null;
  options?: FieldOptions;
}

export interface FieldPatch extends Partial<FieldSpec> {
  physicalName?: string;
}

export interface PlanStatement {
  sql: string;
  description: string;
  destructive: boolean;
}

export interface PlanWarning {
  code: string;
  message: string;
}

export interface PlanView {
  statements: PlanStatement[];
  warnings: PlanWarning[];
  destructive: boolean;
}

export interface RecordView {
  id: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  fields: Record<string, unknown>;
}

export interface ListResult {
  records: RecordView[];
  total: number;
  limit: number;
  offset: number;
}

export type FilterOp =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'contains' | 'startsWith' | 'endsWith'
  | 'in' | 'notIn' | 'isEmpty' | 'isNotEmpty';

export const FILTER_OP_LABELS: Record<FilterOp, string> = {
  eq: 'is',
  neq: 'is not',
  gt: 'is greater than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  contains: 'contains',
  startsWith: 'starts with',
  endsWith: 'ends with',
  in: 'is any of',
  notIn: 'is none of',
  isEmpty: 'is empty',
  isNotEmpty: 'is not empty',
};

/** The operators that take no value, so the form hides the value input. */
export const VALUELESS_OPS: readonly FilterOp[] = ['isEmpty', 'isNotEmpty'];

export interface Filter {
  field: string;
  op: FilterOp;
  value?: unknown;
}

export interface Sort {
  field: string;
  direction: 'asc' | 'desc';
}

export interface RoleDef {
  id: string;
  appId: string;
  name: string;
}

export interface TablePermission {
  tableId: string;
  canCreate: boolean;
  canRead: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  rowFilter: Filter[];
}

export type FieldAccess = 'hidden' | 'read' | 'write';

export interface RolePermissions {
  role: RoleDef;
  tables: TablePermission[];
  fields: { fieldId: string; access: FieldAccess }[];
}

export interface FormulaCheck {
  valid: boolean;
  dependsOn?: string[];
  message?: string;
  position?: number | null;
}

/** The error envelope every failing endpoint returns. */
export interface ApiError {
  code: string;
  message: string;
  fields?: { field: string; message: string }[];
  position?: number | null;
}
