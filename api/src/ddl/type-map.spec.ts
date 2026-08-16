import { describe, expect, it } from 'vitest';
import type { FieldType } from '../metadata/types.ts';
import { field } from '../testing/fixtures.ts';
import { castFor, checkPredicate, pgType } from './type-map.ts';

const ALL_TYPES: readonly FieldType[] = [
  'text', 'longText', 'integer', 'decimal', 'currency', 'date', 'datetime',
  'boolean', 'select', 'multiSelect', 'email', 'url', 'phone', 'autonumber',
  'relation', 'attachment', 'formula',
];

describe('pgType', () => {
  it.each([
    ['text', 'text'],
    ['longText', 'text'],
    ['email', 'text'],
    ['url', 'text'],
    ['phone', 'text'],
    ['select', 'text'],
    ['multiSelect', 'text[]'],
    ['integer', 'bigint'],
    ['currency', 'numeric(19,4)'],
    ['date', 'date'],
    ['datetime', 'timestamptz'],
    ['boolean', 'boolean'],
    ['autonumber', 'bigint'],
    ['relation', 'uuid'],
    ['attachment', 'jsonb'],
  ] as const)('maps %s to %s', (type, expected) => {
    expect(pgType(field({ physicalName: 'c', type }))).toBe(expected);
  });

  it('honours decimal precision and scale, with sane defaults', () => {
    expect(pgType(field({ physicalName: 'c', type: 'decimal' }))).toBe('numeric(18,4)');
    expect(
      pgType(field({ physicalName: 'c', type: 'decimal', options: { precision: 8, scale: 2 } })),
    ).toBe('numeric(8,2)');
  });

  it('resolves a formula to the type of its result', () => {
    expect(
      pgType(field({ physicalName: 'c', type: 'formula', options: { resultType: 'currency' } })),
    ).toBe('numeric(19,4)');
  });

  it('falls back to text for a formula with no declared result type', () => {
    expect(pgType(field({ physicalName: 'c', type: 'formula' }))).toBe('text');
  });

  it('returns a type for every field type, so no case can be forgotten', () => {
    for (const type of ALL_TYPES) {
      expect(pgType(field({ physicalName: 'c', type }))).toBeTruthy();
    }
  });
});

describe('castFor', () => {
  it('is a no-op when the type has not changed', () => {
    expect(castFor('text', 'text', 'notes')).toEqual({ expression: '"notes"', lossy: false });
  });

  it('widens integer to decimal without loss', () => {
    expect(castFor('integer', 'decimal', 'qty')).toEqual({
      expression: '"qty"::numeric',
      lossy: false,
    });
  });

  it('flags narrowing decimal to integer as lossy', () => {
    const cast = castFor('decimal', 'integer', 'price');
    expect(cast).toEqual({ expression: 'round("price")::bigint', lossy: true });
  });

  it('guards a text to integer conversion so non-numeric rows null out rather than erroring', () => {
    const cast = castFor('text', 'integer', 'code');
    expect(cast?.lossy).toBe(true);
    expect(cast?.expression).toContain('CASE WHEN "code" ~');
    expect(cast?.expression).toContain('::bigint');
  });

  it('quotes the column everywhere it appears in the expression', () => {
    const cast = castFor('text', 'decimal', 'amount');
    expect(cast?.expression).not.toMatch(/(^|[^"])amount/);
  });

  it.each([
    ['text', 'relation'],
    ['text', 'attachment'],
    ['text', 'autonumber'],
    ['attachment', 'text'],
    ['relation', 'text'],
    ['boolean', 'integer'],
    ['multiSelect', 'text'],
  ] as const)('refuses %s to %s rather than guessing', (from, to) => {
    expect(castFor(from, to, 'c')).toBeNull();
  });

  it('rejects an unsafe column name before it reaches the expression', () => {
    expect(() => castFor('text', 'integer', 'evil"; DROP TABLE x; --')).toThrow(
      /Unsafe SQL identifier/,
    );
  });
});

describe('checkPredicate', () => {
  it('constrains a select to its choices', () => {
    const f = field({ physicalName: 'status', type: 'select', options: { choices: ['draft', 'sent'] } });
    expect(checkPredicate(f, 'status')).toBe(
      `"status" IS NULL OR "status" IN ('draft', 'sent')`,
    );
  });

  it('escapes quotes in a choice', () => {
    const f = field({ physicalName: 'status', type: 'select', options: { choices: ["it's"] } });
    expect(checkPredicate(f, 'status')).toContain("'it''s'");
  });

  it('requires every multiSelect element to be a known choice', () => {
    const f = field({ physicalName: 'tags', type: 'multiSelect', options: { choices: ['a', 'b'] } });
    expect(checkPredicate(f, 'tags')).toBe(`"tags" IS NULL OR "tags" <@ ARRAY['a', 'b']::text[]`);
  });

  it('omits the constraint when no choices are configured yet', () => {
    expect(checkPredicate(field({ physicalName: 'status', type: 'select' }), 'status')).toBeNull();
    expect(checkPredicate(field({ physicalName: 'tags', type: 'multiSelect' }), 'tags')).toBeNull();
  });

  it('always allows null, so the constraint does not double as a required check', () => {
    for (const type of ['select', 'multiSelect', 'email', 'url'] as const) {
      const predicate = checkPredicate(
        field({ physicalName: 'c', type, options: { choices: ['x'] } }),
        'c',
      );
      expect(predicate).toContain('"c" IS NULL OR');
    }
  });

  it('has no constraint for the types that do not need one', () => {
    for (const type of ['text', 'integer', 'boolean', 'date', 'attachment'] as const) {
      expect(checkPredicate(field({ physicalName: 'c', type }), 'c')).toBeNull();
    }
  });
});
