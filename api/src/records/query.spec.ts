import { describe, expect, it } from 'vitest';
import { field, table } from '../testing/fixtures.ts';
import {
  buildCount,
  buildGet,
  buildInsert,
  buildList,
  buildRestore,
  buildSoftDelete,
  buildUpdate,
  clampLimit,
  DEFAULT_LIMIT,
  MAX_LIMIT,
} from './query.ts';

const orders = table({
  physicalName: 'orders',
  fields: [
    field({ physicalName: 'order_number', label: 'Order Number', type: 'text' }),
    field({ physicalName: 'status', label: 'Status', type: 'select', options: { choices: ['draft', 'sent'] } }),
    field({ physicalName: 'total', label: 'Total', type: 'currency' }),
    field({ physicalName: 'tags', label: 'Tags', type: 'multiSelect', options: { choices: ['rush'] } }),
  ],
});

const SCHEMA = 'app_test';

describe('buildList', () => {
  it('selects system columns alongside user fields, all quoted', () => {
    const { text } = buildList(SCHEMA, orders, {});
    expect(text).toContain('"_id", "_created_at", "_updated_at", "_deleted_at", "_created_by", "_updated_by"');
    expect(text).toContain('"order_number"');
    expect(text).toContain('FROM "app_test"."orders"');
  });

  it('hides soft-deleted rows by default', () => {
    expect(buildList(SCHEMA, orders, {}).text).toContain('WHERE "_deleted_at" IS NULL');
  });

  it('includes them when asked', () => {
    expect(buildList(SCHEMA, orders, { includeDeleted: true }).text).not.toContain('_deleted_at" IS NULL');
  });

  it('orders by newest first when no sort is given', () => {
    expect(buildList(SCHEMA, orders, {}).text).toContain('ORDER BY "_created_at" DESC');
  });

  it('sorts nulls last in both directions, so empty cells never outrank filled ones', () => {
    const { text } = buildList(SCHEMA, orders, {
      sort: [{ field: 'total', direction: 'desc' }, { field: 'status', direction: 'asc' }],
    });
    expect(text).toContain('ORDER BY "total" DESC NULLS LAST, "status" ASC NULLS LAST');
  });

  it('binds every value rather than inlining it', () => {
    const { text, values } = buildList(SCHEMA, orders, {
      filters: [{ field: 'status', op: 'eq', value: 'draft' }],
    });
    expect(text).toContain('"status" = $1');
    expect(values[0]).toBe('draft');
    expect(text).not.toContain('draft');
  });

  it('turns eq against null into IS NULL, which = never matches', () => {
    expect(buildList(SCHEMA, orders, { filters: [{ field: 'status', op: 'eq', value: null }] }).text)
      .toContain('"status" IS NULL');
  });

  it('uses IS DISTINCT FROM for neq, so null rows are not silently excluded', () => {
    expect(buildList(SCHEMA, orders, { filters: [{ field: 'status', op: 'neq', value: 'draft' }] }).text)
      .toContain('"status" IS DISTINCT FROM $1');
  });

  it.each([
    ['contains', '%acme%'],
    ['startsWith', 'acme%'],
    ['endsWith', '%acme'],
  ] as const)('builds %s as a bound ILIKE pattern', (op, pattern) => {
    const { text, values } = buildList(SCHEMA, orders, {
      filters: [{ field: 'order_number', op, value: 'acme' }],
    });
    expect(text).toContain('ILIKE $1');
    expect(values[0]).toBe(pattern);
  });

  it('escapes LIKE wildcards so a literal % stays literal', () => {
    const { values } = buildList(SCHEMA, orders, {
      filters: [{ field: 'order_number', op: 'contains', value: '50%_off' }],
    });
    expect(values[0]).toBe('%50\\%\\_off%');
  });

  it('treats contains on a multiSelect as membership, not substring', () => {
    const { text } = buildList(SCHEMA, orders, {
      filters: [{ field: 'tags', op: 'contains', value: 'rush' }],
    });
    expect(text).toContain('"tags" @> ARRAY[$1]::text[]');
  });

  it('refuses startsWith on a multiSelect rather than producing nonsense', () => {
    expect(() =>
      buildList(SCHEMA, orders, { filters: [{ field: 'tags', op: 'startsWith', value: 'r' }] }),
    ).toThrow(/does not support startsWith/);
  });

  it('binds an in-list as a single array parameter', () => {
    const { text, values } = buildList(SCHEMA, orders, {
      filters: [{ field: 'status', op: 'in', value: ['draft', 'sent'] }],
    });
    expect(text).toContain('"status" = ANY($1)');
    expect(values[0]).toEqual(['draft', 'sent']);
  });

  it('makes notIn include null rows, which is what people mean by "not draft"', () => {
    const { text } = buildList(SCHEMA, orders, {
      filters: [{ field: 'status', op: 'notIn', value: ['draft'] }],
    });
    expect(text).toContain('"status" IS NULL OR NOT');
  });

  it('spells out the empty-list cases instead of relying on ANY semantics', () => {
    expect(buildList(SCHEMA, orders, { filters: [{ field: 'status', op: 'in', value: [] }] }).text)
      .toContain('WHERE "_deleted_at" IS NULL AND false');
    expect(buildList(SCHEMA, orders, { filters: [{ field: 'status', op: 'notIn', value: [] }] }).text)
      .toContain('AND true');
  });

  it('builds isEmpty and isNotEmpty without a parameter', () => {
    expect(buildList(SCHEMA, orders, { filters: [{ field: 'total', op: 'isEmpty' }] }).values).toHaveLength(2);
    expect(buildList(SCHEMA, orders, { filters: [{ field: 'total', op: 'isNotEmpty' }] }).text)
      .toContain('"total" IS NOT NULL');
  });

  it('searches every text-shaped field with one bound pattern', () => {
    const { text, values } = buildList(SCHEMA, orders, { search: 'acme' });
    expect(text).toContain('"order_number" ILIKE $1');
    expect(text).toContain('"status" ILIKE $1');
    expect(text).not.toContain('"total" ILIKE');
    expect(values[0]).toBe('%acme%');
  });

  it('matches nothing when the table has no searchable field', () => {
    const numbersOnly = table({
      physicalName: 't',
      fields: [field({ physicalName: 'n', type: 'integer' })],
    });
    expect(buildList(SCHEMA, numbersOnly, { search: 'x' }).text).toContain('AND false');
  });

  it('coerces a filter value through the field type', () => {
    const { values } = buildList(SCHEMA, orders, {
      filters: [{ field: 'total', op: 'gt', value: '100' }],
    });
    expect(values[0]).toBe(100);
  });

  it('rejects a filter on a field that does not exist', () => {
    expect(() => buildList(SCHEMA, orders, { filters: [{ field: 'nope', op: 'eq', value: 1 }] }))
      .toThrow(/is not a field on this table/);
  });

  it('rejects a sort on a field that does not exist', () => {
    expect(() => buildList(SCHEMA, orders, { sort: [{ field: 'nope', direction: 'asc' }] }))
      .toThrow(/is not a field on this table/);
  });

  it('allows filtering and sorting on system columns', () => {
    expect(() => buildList(SCHEMA, orders, { sort: [{ field: '_created_at', direction: 'asc' }] }))
      .not.toThrow();
  });

  it('binds limit and offset too', () => {
    const { text, values } = buildList(SCHEMA, orders, { limit: 10, offset: 20 });
    expect(text).toMatch(/LIMIT \$\d+ OFFSET \$\d+$/);
    expect(values.slice(-2)).toEqual([10, 20]);
  });
});

describe('clampLimit', () => {
  it('defaults when absent, and caps a request for everything', () => {
    expect(clampLimit(undefined)).toBe(DEFAULT_LIMIT);
    expect(clampLimit(10_000)).toBe(MAX_LIMIT);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(Number.NaN)).toBe(DEFAULT_LIMIT);
  });
});

describe('buildCount', () => {
  it('applies the same filters as the list, so the total matches the page', () => {
    const query = { filters: [{ field: 'status', op: 'eq' as const, value: 'draft' }] };
    expect(buildCount(SCHEMA, orders, query).text).toContain('"status" = $1');
    expect(buildCount(SCHEMA, orders, query).text).toContain('"_deleted_at" IS NULL');
  });
});

describe('buildInsert', () => {
  it('records who created the row', () => {
    const values = new Map([['order_number', 'A-1']]);
    const { text, values: bound } = buildInsert(SCHEMA, orders, values, 'user-1');

    expect(text).toContain('"order_number"');
    expect(text).toContain('"_created_by", "_updated_by"');
    expect(bound).toEqual(['A-1', 'user-1']);
  });

  it('returns the whole row, so the client does not need a follow-up read', () => {
    expect(buildInsert(SCHEMA, orders, new Map(), null).text).toContain('RETURNING "_id"');
  });
});

describe('buildUpdate', () => {
  it('stamps _updated_at and _updated_by on every write', () => {
    const { text } = buildUpdate(SCHEMA, orders, 'id-1', new Map([['status', 'sent']]), 'user-1');
    expect(text).toContain('"_updated_at" = now()');
    expect(text).toContain('"_updated_by" = $2');
  });

  it('refuses to update a soft-deleted row', () => {
    const { text } = buildUpdate(SCHEMA, orders, 'id-1', new Map([['status', 'sent']]), null);
    expect(text).toContain('"_deleted_at" IS NULL');
  });
});

describe('buildGet / buildSoftDelete / buildRestore', () => {
  it('fetches by id, including soft-deleted rows so a restore screen can show one', () => {
    const { text, values } = buildGet(SCHEMA, orders, 'id-1');
    expect(text).toContain('WHERE "_id" = $1');
    expect(text).not.toContain('_deleted_at" IS NULL');
    expect(values).toEqual(['id-1']);
  });

  it('soft-deletes only a live row, so a second delete is a no-op rather than a lie', () => {
    expect(buildSoftDelete(SCHEMA, orders, 'id-1').text).toContain('"_deleted_at" IS NULL');
  });

  it('restores only a deleted row', () => {
    expect(buildRestore(SCHEMA, orders, 'id-1').text).toContain('"_deleted_at" IS NOT NULL');
  });
});
