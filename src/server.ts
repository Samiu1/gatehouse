import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate, waitForDb } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { startExpirySweeper } from './workers/expiry.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  await waitForDb(pool);
  await migrate(pool);
  const app = await buildApp({ pool, config });
  await app.listen({ host: '0.0.0.0', port: config.port });
  const stopSweeper = startExpirySweeper(pool, config.orderHoldSeconds, (err) => app.log.error({ err }, 'expiry sweep failed'));

  const shutdown = async (): Promise<void> => {
    stopSweeper();
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err: unknown) => {
  console.error('startup failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
