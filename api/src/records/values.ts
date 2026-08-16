/**
 * Turning JSON from an HTTP request into something safe to bind.
 *
 * Values never reach SQL as text — they are always bind parameters — so this
 * layer is about types and business rules rather than injection. It exists
 * because Postgres' own error for a bad value ("invalid input syntax for type
 * bigint") is useless to whoever filled in the form.
 */

import { READ_ONLY_TYPES, type FieldDef } from '../metadata/types.ts';

export interface FieldError {
  readonly field: string;
  readonly message: string;
}

export class ValidationError extends Error {
  readonly errors: readonly FieldError[];

  constructor(errors: readonly FieldError[]) {
    super(errors.map((e) => `${e.field}: ${e.message}`).join('; '));
    this.name = 'ValidationError';
    this.errors = errors;
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function fail(field: FieldDef, message: string): never {
  throw new ValidationError([{ field: field.physicalName, message }]);
}

/**
 * Coerce one value for one field, or throw.
 *
 * Strings are accepted for numbers and booleans because HTML forms and query
 * strings only ever produce strings; anything ambiguous is still refused.
 */
export function coerceValue(field: FieldDef, raw: unknown): unknown {
  if (raw === null || raw === undefined || raw === '') {
    if (field.required) fail(field, 'is required');
    return null;
  }

  switch (field.type) {
    case 'text':
    case 'longText':
    case 'email':
    case 'url':
    case 'phone':
    case 'select': {
      if (typeof raw !== 'string') fail(field, 'must be text');
      const choices = field.options.choices;
      if (field.type === 'select' && choices !== undefined && choices.length > 0 && !choices.includes(raw)) {
        fail(field, `must be one of: ${choices.join(', ')}`);
      }
      return raw;
    }

    case 'multiSelect': {
      if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string')) {
        fail(field, 'must be a list of text values');
      }
      const choices = field.options.choices;
      if (choices !== undefined && choices.length > 0) {
        const unknown = (raw as string[]).filter((v) => !choices.includes(v));
        if (unknown.length > 0) fail(field, `unknown values: ${unknown.join(', ')}`);
      }
      return raw;
    }

    case 'integer': {
      const n = typeof raw === 'string' ? Number(raw) : raw;
      if (typeof n !== 'number' || !Number.isFinite(n) || !Number.isInteger(n)) {
        fail(field, 'must be a whole number');
      }
      return n;
    }

    case 'decimal':
    case 'currency': {
      const n = typeof raw === 'string' ? Number(raw) : raw;
      if (typeof n !== 'number' || !Number.isFinite(n)) fail(field, 'must be a number');
      return n;
    }

    case 'boolean': {
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true' || raw === 'false') return raw === 'true';
      fail(field, 'must be true or false');
      break;
    }

    case 'date': {
      if (typeof raw !== 'string' || !ISO_DATE.test(raw)) fail(field, 'must be a date as YYYY-MM-DD');
      if (Number.isNaN(Date.parse(raw))) fail(field, 'is not a real date');
      return raw;
    }

    case 'datetime': {
      if (raw instanceof Date) return raw.toISOString();
      if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) {
        fail(field, 'must be a date and time');
      }
      return new Date(raw as string).toISOString();
    }

    case 'relation': {
      if (typeof raw !== 'string' || !UUID.test(raw)) fail(field, 'must be the id of a related record');
      return raw;
    }

    case 'attachment': {
      if (typeof raw !== 'object') fail(field, 'must be an object or list');
      return JSON.stringify(raw);
    }

    case 'autonumber':
    case 'formula':
      fail(field, 'is read-only');
      break;
  }

  fail(field, 'has an unsupported type');
}

export interface CoercedInput {
  /** physicalName -> bind value, in a stable order. */
  readonly values: ReadonlyMap<string, unknown>;
}

/**
 * Coerce a whole record payload.
 *
 * Unknown keys are rejected rather than ignored: silently dropping a field the
 * caller thought they set is the kind of bug that only surfaces days later. A
 * read-only field is rejected for the same reason — accepting `total: 999` and
 * then returning `total: 42` is worse than saying no. Clients round-tripping a
 * record they fetched should omit the computed fields.
 */
export function coerceRecord(
  fields: readonly FieldDef[],
  payload: Record<string, unknown>,
  options: { partial: boolean },
): CoercedInput {
  const byName = new Map(fields.map((f) => [f.physicalName, f]));
  const errors: FieldError[] = [];
  const values = new Map<string, unknown>();

  for (const key of Object.keys(payload)) {
    if (!byName.has(key)) {
      errors.push({ field: key, message: 'is not a field on this table' });
    }
  }

  for (const field of fields) {
    if (READ_ONLY_TYPES.has(field.type)) {
      if (Object.hasOwn(payload, field.physicalName)) {
        errors.push({ field: field.physicalName, message: 'is read-only' });
      }
      continue;
    }

    const present = Object.hasOwn(payload, field.physicalName);
    if (!present) {
      // On a partial update, absent means "leave it alone". On a create, an
      // absent required field with a default is the database's problem, not ours.
      if (!options.partial && field.required && field.defaultValue === null) {
        errors.push({ field: field.physicalName, message: 'is required' });
      }
      continue;
    }

    try {
      values.set(field.physicalName, coerceValue(field, payload[field.physicalName]));
    } catch (error) {
      if (error instanceof ValidationError) errors.push(...error.errors);
      else throw error;
    }
  }

  if (errors.length > 0) throw new ValidationError(errors);
  return { values };
}
