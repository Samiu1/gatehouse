import { createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { withTx, type Pool } from '../db/pool.js';
import { newId } from '../ids.js';
import { checkWebhookUrl, type Lookup, type PinnedAddress } from '../services/ssrf.js';

export interface DeliveryConfig {
  retryBaseSeconds: number;
  allowedHosts: string[];
  /** H6: 5 s unless a test shortens it. */
  timeoutMs?: number;
  lookup?: Lookup;
}

const MAX_ATTEMPTS = 5;
const TIMEOUT_MS = 5000;
/** A claimed row is invisible to other workers this long; after a crash it is retried with the same id (H7). */
const LEASE_SECONDS = 60;
const BATCH = 20;
const INTERVAL_MS = 200;

interface Claimed {
  id: string;
  webhook_id: string;
  payload_json: string;
  attempts: number;
  url: string;
  secret: string;
}

/** Connect only to the address that passed the SSRF check (no second DNS answer). */
function pinnedLookup(pin: PinnedAddress): LookupFunction {
  return ((_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options?.all) cb(null, [{ address: pin.address, family: pin.family }]);
    else cb(null, pin.address, pin.family);
  }) as unknown as LookupFunction;
}

/**
 * H4, H6: one POST. Resolves with the status code of any response (redirects
 * are not followed; node:http never follows them); rejects on a connection
 * error or when no response arrives within timeoutMs.
 */
function post(rawUrl: string, pin: PinnedAddress | null, body: string, secret: string, timeoutMs: number): Promise<number> {
  const url = new URL(rawUrl);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  const headers = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body).toString(),
    'user-agent': 'Gatehouse-Webhooks/1',
    'x-gatehouse-timestamp': timestamp,
    'x-gatehouse-signature': `sha256=${signature}`,
  };
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(url, { method: 'POST', headers, agent: false, ...(pin ? { lookup: pinnedLookup(pin) } : {}) }, (res) => {
      clearTimeout(timer);
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    const timer = setTimeout(() => req.destroy(new Error('webhook timeout')), timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(body);
  });
}

/** H6, H8, H9: re-check the address, send, record the attempt, then delivered, failed or retry with backoff. */
async function attempt(pool: Pool, row: Claimed, cfg: DeliveryConfig): Promise<void> {
  let status: number | null = null;
  try {
    const pin = await checkWebhookUrl(row.url, cfg.allowedHosts, cfg.lookup);
    status = await post(row.url, pin, row.payload_json, row.secret, cfg.timeoutMs ?? TIMEOUT_MS);
  } catch {
    status = null;
  }
  const ok = status !== null && status >= 200 && status < 300;
  const backoff = cfg.retryBaseSeconds * 2 ** (row.attempts - 1);
  await withTx(pool, async (tx) => {
    // A webhook deleted mid-attempt takes its events and deliveries with it; then there is nothing to record.
    const live = await tx.query('SELECT 1 FROM webhook_events WHERE id = $1 FOR UPDATE', [row.id]);
    if (!live.rowCount) return;
    await tx.query('INSERT INTO webhook_deliveries (id, webhook_id, webhook_event_id, status_code) VALUES ($1, $2, $3, $4)', [
      newId(), row.webhook_id, row.id, status,
    ]);
    await tx.query(
      `UPDATE webhook_events SET
         status = CASE WHEN $2 THEN 'delivered' WHEN attempts >= $3 THEN 'failed' ELSE 'pending' END,
         next_attempt_at = CASE WHEN $2 OR attempts >= $3 THEN next_attempt_at ELSE now() + make_interval(secs => $4) END
       WHERE id = $1`,
      [row.id, ok, MAX_ATTEMPTS, backoff],
    );
  });
}

/**
 * H5-H7: claim due rows (SKIP LOCKED, so concurrent workers never share one),
 * count the attempt and lease them, then deliver outside any transaction.
 * Returns how many were attempted.
 */
export async function deliverDue(pool: Pool, cfg: DeliveryConfig): Promise<number> {
  const { rows } = await pool.query<Claimed>(
    `UPDATE webhook_events e SET attempts = e.attempts + 1, next_attempt_at = now() + make_interval(secs => $1)
       FROM webhooks w
      WHERE w.id = e.webhook_id AND e.id IN (
        SELECT id FROM webhook_events WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at, id FOR UPDATE SKIP LOCKED LIMIT $2)
     RETURNING e.id, e.webhook_id, e.payload_json, e.attempts, w.url, w.secret`,
    [LEASE_SECONDS, BATCH],
  );
  await Promise.all(rows.map((r) => attempt(pool, r, cfg)));
  return rows.length;
}

/** Background delivery loop; never part of an API request (H5). */
export function startWebhookWorker(pool: Pool, cfg: DeliveryConfig, onError: (err: unknown) => void): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    deliverDue(pool, cfg)
      .catch(onError)
      .finally(() => {
        running = false;
      });
  }, INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
