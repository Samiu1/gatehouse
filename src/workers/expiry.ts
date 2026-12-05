import type { Pool } from '../db/pool.js';

const BATCH = 500;
const INTERVAL_MS = 1000;

/**
 * X1: flip overdue pending orders to expired. Rows locked by a pay or cancel
 * in progress are skipped and picked up on the next tick.
 */
export async function expireOverdueOrders(pool: Pool): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE orders SET status = 'expired'
      WHERE id IN (SELECT id FROM orders
                    WHERE status = 'pending' AND expires_at <= now()
                    ORDER BY id FOR UPDATE SKIP LOCKED LIMIT ${BATCH})`,
  );
  return rowCount ?? 0;
}

/** Runs every second; a slow tick is never overlapped by the next. */
export function startExpirySweeper(pool: Pool, onError: (err: unknown) => void): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    expireOverdueOrders(pool)
      .catch(onError)
      .finally(() => {
        running = false;
      });
  }, INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
