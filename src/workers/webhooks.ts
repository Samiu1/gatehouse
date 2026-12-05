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
/** D87: sends in flight per process, and per org, so one org's slow receivers only slow that org. */
const MAX_IN_FLIGHT = 64;
const PER_ORG_IN_FLIGHT = 4;
const INTERVAL_MS = 200;

interface Claimed {
  id: string;
  org_id: string;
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
      // D88: the status is all we need; close now so a trickled body cannot hold the socket.
      resolve(res.statusCode ?? 0);
      res.destroy();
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
    // Webhook before event, the order DELETE takes them in (D86). A webhook deleted
    // mid-attempt takes its events and deliveries with it; then there is nothing to record.
    const hook = await tx.query('SELECT 1 FROM webhooks WHERE id = $1 FOR KEY SHARE', [row.webhook_id]);
    if (!hook.rowCount) return;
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
 * H5-H7, D87: claim up to `limit` due rows, round-robin across orgs and at most
 * PER_ORG_IN_FLIGHT per org counting `busy` (sends this process already has
 * running). SKIP LOCKED, so concurrent workers never share a row. The attempt
 * is counted and the row leased in the claim, before anything is sent.
 */
async function claim(pool: Pool, limit: number, busy: Map<string, number>): Promise<Claimed[]> {
  if (limit <= 0) return [];
  const { rows } = await pool.query<Claimed>(
    `WITH due AS (
       SELECT e.id, row_number() OVER (PARTITION BY w.org_id ORDER BY e.next_attempt_at, e.id) AS n,
              e.next_attempt_at, w.org_id
         FROM webhook_events e JOIN webhooks w ON w.id = e.webhook_id
        WHERE e.status = 'pending' AND e.next_attempt_at <= now()),
     pick AS (
       SELECT d.id FROM due d
         LEFT JOIN unnest($3::text[], $4::int[]) AS b(org_id, busy) ON b.org_id = d.org_id
        WHERE d.n <= $5 - coalesce(b.busy, 0)
        ORDER BY d.n, d.next_attempt_at, d.id LIMIT $2)
     UPDATE webhook_events e SET attempts = e.attempts + 1, next_attempt_at = now() + make_interval(secs => $1)
       FROM webhooks w
      WHERE w.id = e.webhook_id AND e.id IN (
        SELECT id FROM webhook_events
         WHERE id IN (SELECT id FROM pick) AND status = 'pending' AND next_attempt_at <= now()
           FOR UPDATE SKIP LOCKED)
     RETURNING e.id, w.org_id, e.webhook_id, e.payload_json, e.attempts, w.url, w.secret`,
    [LEASE_SECONDS, limit, [...busy.keys()], [...busy.values()], PER_ORG_IN_FLIGHT],
  );
  return rows;
}

/** Claim one round and wait for every send in it. Returns how many were attempted. */
export async function deliverDue(pool: Pool, cfg: DeliveryConfig): Promise<number> {
  const rows = await claim(pool, MAX_IN_FLIGHT, new Map());
  await Promise.all(rows.map((r) => attempt(pool, r, cfg)));
  return rows.length;
}

/**
 * Background delivery, never part of an API request (H5). Keeps up to
 * MAX_IN_FLIGHT sends running and claims again as soon as one finishes, so a
 * slow receiver holds one slot, not the whole worker (D87). stop() resolves
 * once in-flight sends have finished.
 */
export function startWebhookWorker(pool: Pool, cfg: DeliveryConfig, onError: (err: unknown) => void): () => Promise<void> {
  const busy = new Map<string, number>();
  const running = new Set<Promise<void>>();
  let claiming = false;
  let stopped = false;
  const release = (org: string) => {
    const left = (busy.get(org) ?? 1) - 1;
    if (left > 0) busy.set(org, left);
    else busy.delete(org);
  };
  const pump = async (): Promise<void> => {
    if (claiming || stopped) return;
    claiming = true;
    try {
      const rows = await claim(pool, MAX_IN_FLIGHT - running.size, busy);
      for (const row of rows) {
        busy.set(row.org_id, (busy.get(row.org_id) ?? 0) + 1);
        const p: Promise<void> = attempt(pool, row, cfg)
          .catch(onError)
          .finally(() => {
            running.delete(p);
            release(row.org_id);
            void pump();
          });
        running.add(p);
      }
    } catch (err) {
      onError(err);
    } finally {
      claiming = false;
    }
  };
  const timer = setInterval(() => void pump(), INTERVAL_MS);
  timer.unref();
  void pump();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await Promise.allSettled([...running]);
  };
}
