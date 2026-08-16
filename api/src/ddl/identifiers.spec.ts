import { describe, expect, it } from 'vitest';
import {
  allocateName,
  assertSafeDefault,
  constraintName,
  isReserved,
  isSafeDefault,
  MAX_IDENT_LENGTH,
  qualify,
  quoteIdent,
  quoteLiteral,
  slugify,
  tempColumnName,
} from './identifiers.ts';

describe('slugify', () => {
  it('lowercases and joins words with underscores', () => {
    expect(slugify('Order Number')).toBe('order_number');
  });

  it('strips accents rather than dropping the letters', () => {
    expect(slugify('Prix Unité')).toBe('prix_unite');
  });

  it('collapses runs of punctuation into a single underscore', () => {
    expect(slugify('Total  ---  Cost!!')).toBe('total_cost');
  });

  it('prefixes names that would start with a digit', () => {
    expect(slugify('2024 Revenue')).toBe('f_2024_revenue');
  });

  it('never returns a name starting with an underscore, which is reserved for system columns', () => {
    expect(slugify('_id')).not.toMatch(/^_/);
    expect(slugify('   leading')).toBe('leading');
  });

  it('falls back to a usable name when the label is all punctuation', () => {
    expect(slugify('!!!')).toBe('f');
    expect(slugify('!!!')).toMatch(/^[a-z_][a-z0-9_]*$/);
  });

  it('truncates to the Postgres identifier limit', () => {
    expect(slugify('a'.repeat(200))).toHaveLength(MAX_IDENT_LENGTH);
  });
});

describe('allocateName', () => {
  it('renames around reserved words so hand-written SQL stays pleasant', () => {
    expect(isReserved('order')).toBe(true);
    expect(allocateName('Order')).toBe('order_f');
  });

  it('suffixes on collision', () => {
    expect(allocateName('Name', ['name'])).toBe('name_2');
    expect(allocateName('Name', ['name', 'name_2'])).toBe('name_3');
  });

  it('compares case-insensitively against taken names', () => {
    expect(allocateName('Name', ['NAME'])).toBe('name_2');
  });

  it('keeps suffixed names inside the length limit', () => {
    const taken = ['a'.repeat(MAX_IDENT_LENGTH)];
    const allocated = allocateName('a'.repeat(200), taken);
    expect(allocated.length).toBeLessThanOrEqual(MAX_IDENT_LENGTH);
    expect(allocated).not.toBe(taken[0]);
  });

  it('produces something quoteIdent will accept, for any label', () => {
    for (const label of ['Order', '2024', '!!!', 'Prix Unité', '_id', 'a'.repeat(300)]) {
      expect(() => quoteIdent(allocateName(label))).not.toThrow();
    }
  });
});

describe('quoteIdent', () => {
  it('quotes a valid name', () => {
    expect(quoteIdent('order_number')).toBe('"order_number"');
  });

  it('allows system columns, which lead with an underscore', () => {
    expect(quoteIdent('_deleted_at')).toBe('"_deleted_at"');
  });

  it.each([
    ['a name with spaces'],
    ['Uppercase'],
    ['has"quote'],
    ['drop table x; --'],
    [''],
    ['9leading'],
  ])('rejects %j rather than escaping it', (bad) => {
    expect(() => quoteIdent(bad)).toThrow(/Unsafe SQL identifier/);
  });

  it('rejects an over-long name instead of letting Postgres truncate silently', () => {
    expect(() => quoteIdent('a'.repeat(64))).toThrow(/exceeds 63 bytes/);
  });
});

describe('qualify', () => {
  it('validates both halves', () => {
    expect(qualify('app_test', 'orders')).toBe('"app_test"."orders"');
    expect(() => qualify('app test', 'orders')).toThrow(/Unsafe SQL identifier/);
  });
});

describe('quoteLiteral', () => {
  it('doubles embedded single quotes', () => {
    expect(quoteLiteral("O'Brien")).toBe("'O''Brien'");
  });

  it('neutralises a classic injection payload', () => {
    expect(quoteLiteral("'; DROP TABLE users; --")).toBe("'''; DROP TABLE users; --'");
  });
});

describe('tempColumnName', () => {
  it('is deterministic and marked, so a failed migration is spottable', () => {
    expect(tempColumnName('price')).toBe('price__lattice_tmp');
  });

  it('stays inside the identifier limit for a maximal name', () => {
    expect(tempColumnName('a'.repeat(MAX_IDENT_LENGTH)).length).toBeLessThanOrEqual(
      MAX_IDENT_LENGTH,
    );
  });
});

describe('constraintName', () => {
  it('reads naturally when it fits', () => {
    expect(constraintName('uq', 'orders', 'order_number')).toBe('uq_orders_order_number');
    expect(constraintName('pk', 'orders')).toBe('pk_orders');
  });

  it('hashes rather than truncating blindly, so two long names cannot collide', () => {
    const long = 'a'.repeat(40);
    const a = constraintName('uq', long, `${'b'.repeat(30)}_one`);
    const b = constraintName('uq', long, `${'b'.repeat(30)}_two`);

    expect(a.length).toBeLessThanOrEqual(MAX_IDENT_LENGTH);
    expect(b.length).toBeLessThanOrEqual(MAX_IDENT_LENGTH);
    expect(a).not.toBe(b);
  });

  it('is stable across calls, so a later drop finds the earlier add', () => {
    const args = ['fk', 'a'.repeat(50), 'b'.repeat(50)] as const;
    expect(constraintName(...args)).toBe(constraintName(...args));
  });

  it('always produces something quoteIdent accepts', () => {
    expect(() => quoteIdent(constraintName('ix', 'a'.repeat(60), 'b'.repeat(60)))).not.toThrow();
  });
});

describe('isSafeDefault', () => {
  it.each([['0'], ['-12.5'], ["'draft'"], ["'it''s'"], ['true'], ['NULL'], ['now()'], ['gen_random_uuid()'], ["ARRAY['a', 'b']"], ['ARRAY[]']])(
    'accepts %s',
    (good) => {
      expect(isSafeDefault(good)).toBe(true);
    },
  );

  it.each([
    ['(SELECT 1)'],
    ["'a' || 'b'"],
    ['pg_sleep(10)'],
    ["'unterminated"],
    ['1; DROP TABLE x'],
    [''],
    ['   '],
  ])('refuses %j', (bad) => {
    expect(isSafeDefault(bad)).toBe(false);
    expect(() => assertSafeDefault(bad)).toThrow(/Unsafe SQL default/);
  });

  it('returns the trimmed expression when it passes', () => {
    expect(assertSafeDefault("  'draft'  ")).toBe("'draft'");
  });
});
