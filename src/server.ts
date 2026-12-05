import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate, waitForDb } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { startExpirySweeper } from './workers/expiry.js';
import { startWebhookWorker } from './workers/webhooks.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  await waitForDb(pool);
  await migrate(pool);
  const app = await buildApp({ pool, config });
  await app.listen({ host: '0.0.0.0', port: config.port });
  const stopSweeper = startExpirySweeper(pool, config.orderHoldSeconds, (err) => app.log.error({ err }, 'expiry sweep failed'));
  const stopWebhooks = startWebhookWorker(
    pool,
    { retryBaseSeconds: config.webhookRetryBaseSeconds, allowedHosts: config.webhookAllowedHosts },
    (err) => app.log.error({ err }, 'webhook delivery failed'),
  );

  const shutdown = async (): Promise<void> => {
    stopSweeper();
    await stopWebhooks();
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
