/**
 * Entry point. Node 24 runs TypeScript directly, so there is no build step and
 * nothing between the source and what actually executes.
 */

import { bootstrapCatalog } from './metadata/bootstrap.ts';
import { closePool, databaseUrl, getPool } from './db/pool.ts';
import { createServer } from './http/app.ts';

const PORT = Number(process.env['PORT'] ?? 4400);

async function main(): Promise<void> {
  // The catalog is created on boot rather than by a migration command, because
  // it is fixed, tiny, and idempotent — there is nothing to version yet.
  await bootstrapCatalog(getPool());

  const server = createServer().listen(PORT, () => {
    console.log(`[lattice] api listening on http://localhost:${PORT}`);
    console.log(`[lattice] database ${databaseUrl().replace(/:[^:@]*@/, ':***@')}`);
  });

  const shutdown = (signal: string): void => {
    console.log(`\n[lattice] ${signal} received, shutting down`);
    server.close(() => {
      void closePool().then(() => process.exit(0));
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error('[lattice] failed to start:', error);
  process.exit(1);
});
