import { createHash } from 'node:crypto';
import type { Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';

/** A response kept as the exact bytes sent, so replays are identical (I2). */
export interface StoredResponse {
  status: number;
  body: string;
}

/** I1: 1 to 255 printable ASCII characters. */
const KEY_PATTERN = /^[\x20-\x7E]{1,255}$/;

export function requireIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !KEY_PATTERN.test(raw)) {
    throw new AppError('validation_error', 'Idempotency-Key header must be 1 to 255 printable ASCII characters');
  }
  return raw;
}

export function hashRequest(canonical: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * I2-I5, insert first: the key row is inserted before any work, so a concurrent
 * request with the same key blocks on the primary key until this transaction
 * ends. If the work throws, the transaction (and the key) rolls back (I4).
 */
export async function withIdempotency(
  tx: Tx,
  id: { userId: string; scope: string; key: string; hash: string },
  work: () => Promise<StoredResponse>,
): Promise<StoredResponse> {
  const inserted = await tx.query(
    `INSERT INTO idempotency_keys (user_id, scope, key, request_hash) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, scope, key) DO NOTHING`,
    [id.userId, id.scope, id.key, id.hash],
  );
  if (inserted.rowCount === 0) {
    const { rows } = await tx.query<{ request_hash: string; status_code: number; response_body: string }>(
      'SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE user_id = $1 AND scope = $2 AND key = $3',
      [id.userId, id.scope, id.key],
    );
    const stored = rows[0];
    if (!stored || stored.request_hash !== id.hash) {
      throw new AppError('idempotency_conflict', 'Idempotency-Key was already used with a different request');
    }
    return { status: stored.status_code, body: stored.response_body };
  }
  const result = await work();
  await tx.query(
    'UPDATE idempotency_keys SET status_code = $4, response_body = $5 WHERE user_id = $1 AND scope = $2 AND key = $3',
    [id.userId, id.scope, id.key, result.status, result.body],
  );
  return result;
}
