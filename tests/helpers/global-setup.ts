import { execSync } from 'node:child_process';
import { createPool } from '../../src/db/pool.js';
import { migrate } from '../../src/db/migrate.js';

const DEFAULT_URL = 'postgres://gatehouse:gatehouse-test-password@127.0.0.1:55432/gatehouse_test';

async function reachable(url: string): Promise<boolean> {
  const pool = createPool(url, 1);
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

/** Start the throwaway test DB if it is not up, then migrate it once. */
export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? DEFAULT_URL;
  if (!(await reachable(url))) {
    execSync('docker compose -f docker-compose.test.yml up -d --wait', { stdio: 'inherit' });
  }
  const pool = createPool(url, 2);
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}
