/**
 * Runs a `DdlPlan`. This is the only file in the DDL layer that touches a
 * connection — everything upstream of it is pure string generation.
 *
 * Execution is always transactional. Postgres rolls DDL back like anything
 * else, so a plan that fails on its third statement leaves the schema exactly
 * as it was. That is a stronger guarantee than replaying `undo` statements by
 * hand, which is why `invert` exists for previews rather than for recovery.
 */

import type { Queryable } from '../db/pool.ts';
import { withTransaction } from '../db/pool.ts';
import type { DdlPlan, Statement } from './plan.ts';
import { isDestructive } from './plan.ts';

export interface ExecuteOptions {
  /**
   * Destructive plans are refused unless this is set. It exists so a caller has
   * to say "yes, delete the column" in code, not just in a UI dialog.
   */
  allowDestructive?: boolean;
}

export interface ExecutedStatement {
  readonly sql: string;
  readonly description: string;
  readonly rowCount: number | null;
}

export interface ExecutionResult {
  readonly executed: readonly ExecutedStatement[];
}

export class DestructivePlanError extends Error {
  constructor(descriptions: readonly string[]) {
    super(
      `Plan is destructive and allowDestructive was not set: ${descriptions.join('; ')}`,
    );
    this.name = 'DestructivePlanError';
  }
}

export class StatementFailedError extends Error {
  readonly statement: Statement;

  constructor(statement: Statement, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`${statement.description} failed: ${detail}\n  SQL: ${statement.sql}`, { cause });
    this.name = 'StatementFailedError';
    this.statement = statement;
  }
}

/** Run every statement on an existing connection or transaction, in order. */
export async function runPlan(
  db: Queryable,
  plan: DdlPlan,
  options: ExecuteOptions = {},
): Promise<ExecutionResult> {
  if (isDestructive(plan) && options.allowDestructive !== true) {
    throw new DestructivePlanError(
      plan.statements.filter((s) => s.destructive).map((s) => s.description),
    );
  }

  const executed: ExecutedStatement[] = [];
  for (const stmt of plan.statements) {
    try {
      const result = await db.query(stmt.sql);
      executed.push({
        sql: stmt.sql,
        description: stmt.description,
        rowCount: result.rowCount,
      });
    } catch (error) {
      throw new StatementFailedError(stmt, error);
    }
  }

  return { executed };
}

/** Run a plan in its own transaction, so a failure leaves nothing behind. */
export async function executePlan(
  plan: DdlPlan,
  options: ExecuteOptions = {},
): Promise<ExecutionResult> {
  return withTransaction((tx) => runPlan(tx, plan, options));
}
