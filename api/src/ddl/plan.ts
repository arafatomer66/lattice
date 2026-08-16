/**
 * The unit of work the DDL generator produces.
 *
 * Generators never execute anything. They return a `DdlPlan` — an ordered list
 * of statements plus whatever the user needs to be warned about — and the
 * caller decides whether to run it, show it, or throw it away. That split is
 * what makes the entire generator testable without a database.
 */

export type WarningCode =
  /** The conversion can null out values that do not survive the cast. */
  | 'lossyCast'
  /** A lossy cast into a NOT NULL column: rows that fail will abort the migration. */
  | 'lossyCastNotNull'
  /** The statement destroys data outright. */
  | 'dataLoss'
  /** A constraint is being added to existing rows that may not satisfy it. */
  | 'constraintOnExistingRows';

export interface PlanWarning {
  readonly code: WarningCode;
  readonly message: string;
}

export interface Statement {
  /** The SQL to execute. Always a single statement, no trailing semicolon. */
  readonly sql: string;
  /** Plain-language summary, surfaced in the migration preview and audit log. */
  readonly description: string;
  /** True when running this can destroy or overwrite data. */
  readonly destructive: boolean;
  /**
   * SQL that puts the schema back the way it was, or `null` when no such
   * statement exists (you cannot un-drop a column). A plan is only reversible
   * when every statement in it carries an undo.
   */
  readonly undo: string | null;
}

export interface DdlPlan {
  readonly statements: readonly Statement[];
  readonly warnings: readonly PlanWarning[];
}

interface StatementInit {
  sql: string;
  description: string;
  destructive?: boolean;
  undo?: string | null;
}

export function statement(init: StatementInit): Statement {
  return {
    sql: init.sql,
    description: init.description,
    destructive: init.destructive ?? false,
    undo: init.undo ?? null,
  };
}

export function makePlan(
  statements: readonly Statement[],
  warnings: readonly PlanWarning[] = [],
): DdlPlan {
  return { statements, warnings };
}

export const EMPTY_PLAN: DdlPlan = makePlan([]);

/** Concatenate plans in order, preserving statement sequence and warnings. */
export function mergePlans(...plans: readonly DdlPlan[]): DdlPlan {
  return makePlan(
    plans.flatMap((p) => p.statements),
    plans.flatMap((p) => p.warnings),
  );
}

export function isDestructive(plan: DdlPlan): boolean {
  return plan.statements.some((s) => s.destructive);
}

export function isReversible(plan: DdlPlan): boolean {
  return plan.statements.every((s) => s.undo !== null);
}

/**
 * Build the plan that undoes `plan`: every undo, in reverse order.
 *
 * Throws when any statement is irreversible rather than returning a partial
 * rollback — half a rollback is worse than none, because it looks like it
 * worked. Callers wanting best-effort recovery should wrap execution in a
 * transaction instead, which is what the executor does.
 */
export function invert(plan: DdlPlan): DdlPlan {
  const undone: Statement[] = [];
  for (let i = plan.statements.length - 1; i >= 0; i--) {
    const s = plan.statements[i]!;
    if (s.undo === null) {
      throw new Error(`Statement is not reversible: ${s.description}`);
    }
    undone.push(
      statement({
        sql: s.undo,
        description: `Revert: ${s.description}`,
        destructive: true,
        undo: s.sql,
      }),
    );
  }
  return makePlan(undone);
}

/** Debug/preview rendering. Not used for execution — the executor runs statements one at a time. */
export function renderPlan(plan: DdlPlan): string {
  return plan.statements.map((s) => `${s.sql};`).join('\n');
}
