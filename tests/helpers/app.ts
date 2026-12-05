import type { FastifyInstance } from 'fastify';
import { buildApp, type AppDeps } from '../../src/app.js';
import { loadConfig, type Config } from '../../src/config.js';
import { createPool, type Pool } from '../../src/db/pool.js';

let shared: Pool | undefined;

export function testPool(): Pool {
  shared ??= createPool(process.env.DATABASE_URL as string);
  return shared;
}

export async function closeTestPool(): Promise<void> {
  await shared?.end();
  shared = undefined;
}

/** Build an app on the shared test pool. setup() may add test-only routes. */
export async function makeApp(
  opts: {
    logger?: AppDeps['logger'];
    pool?: Pool;
    setup?: (app: FastifyInstance) => void;
    config?: Partial<Config>;
  } = {},
): Promise<FastifyInstance> {
  const app = await buildApp({
    pool: opts.pool ?? testPool(),
    config: { ...loadConfig(), ...opts.config },
    logger: opts.logger ?? false,
  });
  opts.setup?.(app);
  await app.ready();
  return app;
}

/** Empty every app table between tests. */
export async function resetDb(): Promise<void> {
  const { rows } = await testPool().query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> 'schema_migrations'`,
  );
  if (rows.length === 0) return;
  const list = rows.map((r) => `"${r.tablename}"`).join(', ');
  await testPool().query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}
