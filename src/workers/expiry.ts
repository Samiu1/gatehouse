import type { Pool } from '../db/pool.js';
import { promoteWaiting } from '../services/waitlist.js';

const BATCH = 500;
/** D74: four times a second, so promotions after an expiry land quickly. */
const INTERVAL_MS = 250;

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

/** W4, W5: holds that expire on their own (no request running) promote the next people in line. */
export function promoteWaitlists(pool: Pool, holdSeconds: number): Promise<number> {
  return promoteWaiting(pool, holdSeconds, { skipLocked: true });
}

/** Runs every INTERVAL_MS; a slow tick is never overlapped by the next. */
export function startExpirySweeper(pool: Pool, holdSeconds: number, onError: (err: unknown) => void): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    expireOverdueOrders(pool)
      .then(() => promoteWaitlists(pool, holdSeconds))
      .catch(onError)
      .finally(() => {
        running = false;
      });
  }, INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
