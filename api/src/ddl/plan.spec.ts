import { describe, expect, it } from 'vitest';
import {
  EMPTY_PLAN,
  invert,
  isDestructive,
  isReversible,
  makePlan,
  mergePlans,
  renderPlan,
  statement,
} from './plan.ts';

const add = statement({
  sql: 'ALTER TABLE "t" ADD COLUMN "c" text',
  description: 'Add c',
  undo: 'ALTER TABLE "t" DROP COLUMN "c"',
});

const drop = statement({
  sql: 'ALTER TABLE "t" DROP COLUMN "c"',
  description: 'Drop c',
  destructive: true,
});

describe('statement', () => {
  it('defaults to non-destructive and irreversible', () => {
    const s = statement({ sql: 'SELECT 1', description: 'noop' });
    expect(s.destructive).toBe(false);
    expect(s.undo).toBeNull();
  });
});

describe('mergePlans', () => {
  it('preserves order across plans', () => {
    const merged = mergePlans(makePlan([add]), makePlan([drop]));
    expect(merged.statements.map((s) => s.description)).toEqual(['Add c', 'Drop c']);
  });

  it('carries warnings through', () => {
    const warned = makePlan([], [{ code: 'dataLoss', message: 'boom' }]);
    expect(mergePlans(makePlan([add]), warned).warnings).toHaveLength(1);
  });

  it('treats an empty plan as an identity', () => {
    expect(mergePlans(EMPTY_PLAN, makePlan([add]), EMPTY_PLAN).statements).toHaveLength(1);
  });
});

describe('isDestructive / isReversible', () => {
  it('flags a plan containing any destructive statement', () => {
    expect(isDestructive(makePlan([add]))).toBe(false);
    expect(isDestructive(makePlan([add, drop]))).toBe(true);
  });

  it('is reversible only when every statement carries an undo', () => {
    expect(isReversible(makePlan([add]))).toBe(true);
    expect(isReversible(makePlan([add, drop]))).toBe(false);
    expect(isReversible(EMPTY_PLAN)).toBe(true);
  });
});

describe('invert', () => {
  it('replays the undos in reverse order', () => {
    const second = statement({
      sql: 'CREATE INDEX "i" ON "t" ("c")',
      description: 'Index c',
      undo: 'DROP INDEX "i"',
    });

    const inverted = invert(makePlan([add, second]));
    expect(inverted.statements.map((s) => s.sql)).toEqual([
      'DROP INDEX "i"',
      'ALTER TABLE "t" DROP COLUMN "c"',
    ]);
  });

  it('makes the inverse itself invertible, so it round-trips', () => {
    const plan = makePlan([add]);
    expect(invert(invert(plan)).statements.map((s) => s.sql)).toEqual([add.sql]);
  });

  it('refuses a partial rollback rather than producing one that looks complete', () => {
    expect(() => invert(makePlan([add, drop]))).toThrow(/not reversible/);
  });
});

describe('renderPlan', () => {
  it('joins statements into runnable SQL', () => {
    expect(renderPlan(makePlan([add, drop]))).toBe(`${add.sql};\n${drop.sql};`);
  });
});
