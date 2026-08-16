import { describe, expect, it } from 'vitest';
import { field } from '../testing/fixtures.ts';
import { coerceRecord, coerceValue, ValidationError } from './values.ts';

const text = field({ physicalName: 'notes', type: 'text' });

describe('coerceValue', () => {
  it('treats null, undefined and empty string as empty', () => {
    for (const empty of [null, undefined, '']) {
      expect(coerceValue(text, empty)).toBeNull();
    }
  });

  it('refuses an empty value for a required field', () => {
    expect(() => coerceValue({ ...text, required: true }, null)).toThrow(/is required/);
  });

  it('accepts strings for text-shaped types', () => {
    expect(coerceValue(text, 'hello')).toBe('hello');
    expect(() => coerceValue(text, 42)).toThrow(/must be text/);
  });

  it('checks a select against its choices before the database has to', () => {
    const status = field({ physicalName: 's', type: 'select', options: { choices: ['a', 'b'] } });
    expect(coerceValue(status, 'a')).toBe('a');
    expect(() => coerceValue(status, 'c')).toThrow(/must be one of: a, b/);
  });

  it('allows any value for a select with no choices configured', () => {
    expect(coerceValue(field({ physicalName: 's', type: 'select' }), 'anything')).toBe('anything');
  });

  it('validates every element of a multiSelect', () => {
    const tags = field({ physicalName: 't', type: 'multiSelect', options: { choices: ['x', 'y'] } });
    expect(coerceValue(tags, ['x'])).toEqual(['x']);
    expect(() => coerceValue(tags, ['x', 'z'])).toThrow(/unknown values: z/);
    expect(() => coerceValue(tags, 'x')).toThrow(/must be a list/);
  });

  it('accepts numeric strings, because forms and query strings only produce strings', () => {
    expect(coerceValue(field({ physicalName: 'n', type: 'integer' }), '42')).toBe(42);
    expect(coerceValue(field({ physicalName: 'n', type: 'currency' }), '10.5')).toBe(10.5);
    expect(coerceValue(field({ physicalName: 'b', type: 'boolean' }), 'true')).toBe(true);
  });

  it('refuses a fractional value for an integer rather than rounding it silently', () => {
    expect(() => coerceValue(field({ physicalName: 'n', type: 'integer' }), 1.5)).toThrow(
      /whole number/,
    );
  });

  it.each([['abc'], [Number.NaN], [Infinity]])('refuses %s as a number', (bad) => {
    expect(() => coerceValue(field({ physicalName: 'n', type: 'decimal' }), bad)).toThrow();
  });

  it('requires a date to be an unambiguous ISO day', () => {
    const d = field({ physicalName: 'd', type: 'date' });
    expect(coerceValue(d, '2026-02-01')).toBe('2026-02-01');
    expect(() => coerceValue(d, '01/02/2026')).toThrow(/YYYY-MM-DD/);
    expect(() => coerceValue(d, '2026-13-45')).toThrow(/not a real date/);
  });

  it('normalises a datetime to ISO', () => {
    const dt = field({ physicalName: 'dt', type: 'datetime' });
    expect(coerceValue(dt, '2026-02-01T10:00:00Z')).toBe('2026-02-01T10:00:00.000Z');
    expect(() => coerceValue(dt, 'sometime')).toThrow(/date and time/);
  });

  it('requires a relation to look like an id', () => {
    const rel = field({ physicalName: 'r', type: 'relation' });
    const id = '00000000-0000-4000-8000-000000000000';
    expect(coerceValue(rel, id)).toBe(id);
    expect(() => coerceValue(rel, 'acme')).toThrow(/id of a related record/);
  });

  it('serialises an attachment for jsonb', () => {
    expect(coerceValue(field({ physicalName: 'a', type: 'attachment' }), { name: 'x.pdf' })).toBe(
      '{"name":"x.pdf"}',
    );
  });

  it.each([['autonumber'], ['formula']] as const)('refuses a write to a %s field', (type) => {
    expect(() => coerceValue(field({ physicalName: 'c', type }), 1)).toThrow(/read-only/);
  });
});

describe('coerceRecord', () => {
  const fields = [
    field({ physicalName: 'name', label: 'Name', type: 'text', required: true }),
    field({ physicalName: 'qty', label: 'Qty', type: 'integer' }),
    field({ physicalName: 'seq', label: 'Seq', type: 'autonumber' }),
  ];

  it('collects every problem rather than stopping at the first', () => {
    try {
      coerceRecord(fields, { name: 5, qty: 'abc' }, { partial: false });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).errors.map((e) => e.field).sort()).toEqual(['name', 'qty']);
    }
  });

  it('rejects an unknown key instead of dropping it silently', () => {
    expect(() => coerceRecord(fields, { name: 'a', nope: 1 }, { partial: false })).toThrow(
      /is not a field on this table/,
    );
  });

  it('requires a required field on create', () => {
    expect(() => coerceRecord(fields, { qty: 1 }, { partial: false })).toThrow(/name: is required/);
  });

  it('lets a default cover a missing required field', () => {
    const withDefault = [{ ...fields[0]!, defaultValue: "'unnamed'" }];
    expect(() => coerceRecord(withDefault, {}, { partial: false })).not.toThrow();
  });

  it('leaves absent fields alone on a partial update', () => {
    const { values } = coerceRecord(fields, { qty: 3 }, { partial: true });
    expect([...values.keys()]).toEqual(['qty']);
  });

  it('refuses a write to a read-only field rather than dropping it silently', () => {
    expect(() => coerceRecord(fields, { name: 'a', seq: 99 }, { partial: false })).toThrow(
      /seq: is read-only/,
    );
  });

  it('never writes a read-only field when it is simply absent', () => {
    const { values } = coerceRecord(fields, { name: 'a' }, { partial: false });
    expect(values.has('seq')).toBe(false);
  });

  it('keeps an explicit null, which means "clear this"', () => {
    const { values } = coerceRecord(fields, { qty: null }, { partial: true });
    expect(values.get('qty')).toBeNull();
  });
});
