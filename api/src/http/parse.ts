/**
 * Query-string parsing for the record list endpoint.
 *
 * Everything here is defensive: the values arrive as `unknown` from Express and
 * are shaped into a `ListQuery` or rejected. The query builder trusts that its
 * input is well-formed, so this is where malformed input has to stop.
 */

import { BadRequestError } from '../errors.ts';
import { ADMIN, type Principal } from '../permissions/types.ts';
import { FILTER_OPS, type Filter, type FilterOp, type ListQuery, type Sort } from '../records/query.ts';

const OPS: ReadonlySet<string> = new Set(FILTER_OPS);

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseNumber(value: unknown, label: string): number | undefined {
  const text = asString(value);
  if (text === undefined || text === '') return undefined;
  const n = Number(text);
  if (!Number.isFinite(n)) throw new BadRequestError(`${label} must be a number`);
  return n;
}

/** `sort=name:asc,total:desc` — the compact form, because it ends up in bookmarked URLs. */
export function parseSort(value: unknown): Sort[] | undefined {
  const text = asString(value);
  if (text === undefined || text.trim() === '') return undefined;

  return text.split(',').map((entry) => {
    const [field = '', direction = 'asc'] = entry.split(':');
    if (field.trim() === '') throw new BadRequestError('sort needs a field name');
    if (direction !== 'asc' && direction !== 'desc') {
      throw new BadRequestError(`sort direction must be asc or desc, got "${direction}"`);
    }
    return { field: field.trim(), direction };
  });
}

/** `filter=[{"field":"status","op":"eq","value":"draft"}]` */
export function parseFilters(value: unknown): Filter[] | undefined {
  const text = asString(value);
  if (text === undefined || text.trim() === '') return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BadRequestError('filter must be valid JSON');
  }

  if (!Array.isArray(parsed)) throw new BadRequestError('filter must be a JSON array');

  return parsed.map((entry): Filter => {
    if (typeof entry !== 'object' || entry === null) {
      throw new BadRequestError('each filter must be an object');
    }
    const { field, op, value: v } = entry as Record<string, unknown>;

    if (typeof field !== 'string' || field === '') {
      throw new BadRequestError('each filter needs a field');
    }
    if (typeof op !== 'string' || !OPS.has(op)) {
      throw new BadRequestError(`unknown filter operator "${String(op)}"`);
    }
    return v === undefined ? { field, op: op as FilterOp } : { field, op: op as FilterOp, value: v };
  });
}

export function parseListQuery(query: Record<string, unknown>): ListQuery {
  const filters = parseFilters(query['filter']);
  const sort = parseSort(query['sort']);
  const limit = parseNumber(query['limit'], 'limit');
  const offset = parseNumber(query['offset'], 'offset');
  const search = asString(query['search']);

  return {
    ...(filters === undefined ? {} : { filters }),
    ...(sort === undefined ? {} : { sort }),
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
    ...(search === undefined ? {} : { search }),
    includeDeleted: query['includeDeleted'] === 'true',
  };
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Who is making the change, for the `_created_by` / `_updated_by` columns.
 *
 * A header is a placeholder for real authentication, which is Phase 6. It is
 * validated as a UUID so the column stays trustworthy, and anything else is
 * treated as anonymous rather than accepted.
 */
export function parseActor(header: unknown): string | null {
  const value = asString(header);
  return value !== undefined && UUID.test(value) ? value : null;
}

/**
 * Which role, if any, this request is acting as.
 *
 * No header means administrator. That is the right default while there is no
 * authentication: it keeps the designer usable, and it is a single obvious
 * place to replace once real sign-in exists rather than a rule spread across
 * every handler.
 */
export function parsePrincipal(header: unknown): Principal {
  const value = asString(header);
  return value !== undefined && UUID.test(value) ? { kind: 'role', roleId: value } : ADMIN;
}

export function requireBody(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  return body as Record<string, unknown>;
}
