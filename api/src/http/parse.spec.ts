import { describe, expect, it } from 'vitest';
import { parseActor, parseFilters, parseListQuery, parseSort, requireBody } from './parse.ts';

describe('parseSort', () => {
  it('parses the compact form used in URLs', () => {
    expect(parseSort('name:asc,total:desc')).toEqual([
      { field: 'name', direction: 'asc' },
      { field: 'total', direction: 'desc' },
    ]);
  });

  it('defaults to ascending', () => {
    expect(parseSort('name')).toEqual([{ field: 'name', direction: 'asc' }]);
  });

  it('is absent rather than empty when not supplied', () => {
    expect(parseSort(undefined)).toBeUndefined();
    expect(parseSort('  ')).toBeUndefined();
  });

  it('rejects a direction that is not asc or desc', () => {
    expect(() => parseSort('name:sideways')).toThrow(/asc or desc/);
  });

  it('rejects an empty field name', () => {
    expect(() => parseSort(':asc')).toThrow(/needs a field name/);
  });
});

describe('parseFilters', () => {
  it('parses a JSON array of filters', () => {
    expect(parseFilters('[{"field":"status","op":"eq","value":"draft"}]')).toEqual([
      { field: 'status', op: 'eq', value: 'draft' },
    ]);
  });

  it('omits value entirely for the operators that take none', () => {
    expect(parseFilters('[{"field":"total","op":"isEmpty"}]')).toEqual([
      { field: 'total', op: 'isEmpty' },
    ]);
  });

  it('rejects malformed JSON with a message about JSON', () => {
    expect(() => parseFilters('not json')).toThrow(/valid JSON/);
  });

  it('rejects a JSON object where an array is required', () => {
    expect(() => parseFilters('{"field":"a"}')).toThrow(/JSON array/);
  });

  it('rejects an unknown operator rather than passing it to the builder', () => {
    expect(() => parseFilters('[{"field":"a","op":"dropTable"}]')).toThrow(/unknown filter operator/);
  });

  it('rejects a filter with no field', () => {
    expect(() => parseFilters('[{"op":"eq","value":1}]')).toThrow(/needs a field/);
  });
});

describe('parseListQuery', () => {
  it('reads every supported parameter', () => {
    expect(
      parseListQuery({
        filter: '[{"field":"status","op":"eq","value":"draft"}]',
        sort: 'status:desc',
        limit: '25',
        offset: '50',
        search: 'acme',
        includeDeleted: 'true',
      }),
    ).toEqual({
      filters: [{ field: 'status', op: 'eq', value: 'draft' }],
      sort: [{ field: 'status', direction: 'desc' }],
      limit: 25,
      offset: 50,
      search: 'acme',
      includeDeleted: true,
    });
  });

  it('omits absent parameters rather than setting them to undefined', () => {
    expect(parseListQuery({})).toEqual({ includeDeleted: false });
  });

  it('treats anything but the literal "true" as not including deleted rows', () => {
    expect(parseListQuery({ includeDeleted: '1' }).includeDeleted).toBe(false);
  });

  it('rejects a non-numeric limit', () => {
    expect(() => parseListQuery({ limit: 'lots' })).toThrow(/limit must be a number/);
  });
});

describe('parseActor', () => {
  it('accepts a UUID', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect(parseActor(id)).toBe(id);
  });

  it('treats anything else as anonymous rather than trusting it', () => {
    expect(parseActor('admin')).toBeNull();
    expect(parseActor(undefined)).toBeNull();
  });
});

describe('requireBody', () => {
  it('accepts an object', () => {
    expect(requireBody({ a: 1 })).toEqual({ a: 1 });
  });

  it.each([[null], [[1, 2]], ['text'], [undefined]])('rejects %j', (bad) => {
    expect(() => requireBody(bad)).toThrow(/must be a JSON object/);
  });
});
