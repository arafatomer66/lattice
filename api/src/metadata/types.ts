/**
 * The metadata model. This is the source of truth that the DDL generator
 * turns into physical Postgres objects.
 *
 * Logical names (`label`) are what the user sees and can change freely.
 * Physical names (`physicalName`) are what exists in Postgres. They are
 * allocated once and only ever changed through an explicit rename, so a
 * label edit never silently breaks a query.
 */

export type FieldType =
  | 'text'
  | 'longText'
  | 'integer'
  | 'decimal'
  | 'currency'
  | 'date'
  | 'datetime'
  | 'boolean'
  | 'select'
  | 'multiSelect'
  | 'email'
  | 'url'
  | 'phone'
  | 'autonumber'
  | 'relation'
  | 'attachment'
  | 'formula';

/** Types the user may not write to directly. */
export const READ_ONLY_TYPES: ReadonlySet<FieldType> = new Set<FieldType>([
  'autonumber',
  'formula',
]);

export interface FieldOptions {
  /** decimal only — total digits and digits after the point. */
  precision?: number;
  scale?: number;
  /** select / multiSelect only — the permitted values. */
  choices?: readonly string[];
  /** relation only — the table this field points at. */
  relatedTableId?: string;
  /** relation only — what happens to this row when the target row is deleted. */
  onDelete?: 'restrict' | 'setNull' | 'cascade';
  /** formula only — the result type the expression engine will produce. */
  resultType?: Exclude<FieldType, 'formula' | 'relation' | 'attachment'>;
  /** formula only — the expression itself, e.g. `ROUND({qty} * {unit_price}, 2)`. */
  expression?: string;
}

export interface FieldDef {
  id: string;
  label: string;
  physicalName: string;
  type: FieldType;
  required: boolean;
  unique: boolean;
  /** A SQL literal, already validated. `null` means no default. */
  defaultValue: string | null;
  options: FieldOptions;
}

export interface TableDef {
  id: string;
  appId: string;
  label: string;
  physicalName: string;
  fields: readonly FieldDef[];
}

export interface AppDef {
  id: string;
  label: string;
  /** Every app gets its own Postgres schema, so drops and exports are clean. */
  schemaName: string;
}

/**
 * Columns every generated table carries. They are prefixed so they can never
 * collide with a user field (the slugifier strips leading underscores).
 */
export const SYSTEM_COLUMNS = [
  '_id',
  '_created_at',
  '_updated_at',
  '_deleted_at',
  '_created_by',
  '_updated_by',
] as const;

export type SystemColumn = (typeof SYSTEM_COLUMNS)[number];
