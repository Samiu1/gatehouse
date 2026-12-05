import { randomBytes } from 'node:crypto';
import type { Pool, Tx } from '../db/pool.js';
import type { Cursor } from '../http/pagination.js';
import { newId } from '../ids.js';
import { ledTeamIds } from './access.js';

/** H2: the only event types. */
export const EVENT_TYPES = ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface WebhookRow {
  id: string;
  seq: number;
  org_id: string;
  url: string;
  events: string[];
  created_by: string | null;
  scope: 'owner' | 'lead';
  created_at: Date;
}

const COLS = 'w.id, w.seq, w.org_id, w.url, w.events, w.created_by, w.scope, w.created_at';
const KEYSET = (alias: string) =>
  `($2::timestamptz IS NULL OR (${alias}.created_at, ${alias}.seq) > ($2::timestamptz, $3::bigint))
   ORDER BY ${alias}.created_at, ${alias}.seq LIMIT $4`;
const keyset = (after: Cursor | null, limit: number) => [after?.createdAt ?? null, after?.seq ?? 0, limit + 1];

/** H1, AD12: the secret is 32 random bytes as hex and is returned only here. Scope is fixed at creation. */
export async function createWebhook(
  pool: Pool,
  w: { orgId: string; createdBy: string; scope: 'owner' | 'lead'; url: string; events: string[] },
): Promise<{ webhook: WebhookRow; secret: string }> {
  const secret = randomBytes(32).toString('hex');
  const { rows } = await pool.query<WebhookRow>(
    `INSERT INTO webhooks AS w (id, org_id, url, events, secret, created_by, scope) VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${COLS}`,
    [newId(), w.orgId, w.url, w.events, secret, w.createdBy, w.scope],
  );
  return { webhook: rows[0] as WebhookRow, secret };
}

/** H1, AD12: owners see every webhook of the org; a lead only their own (createdBy). */
export async function listWebhooks(pool: Pool, orgId: string, createdBy: string | null, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<WebhookRow>(
    `SELECT ${COLS} FROM webhooks w WHERE w.org_id = $1 AND ($5::text IS NULL OR w.created_by = $5) AND ${KEYSET('w')}`,
    [orgId, ...keyset(after, limit), createdBy],
  );
  return rows;
}

export async function findWebhook(pool: Pool, orgId: string, id: string): Promise<WebhookRow | null> {
  const { rows } = await pool.query<WebhookRow>(`SELECT ${COLS} FROM webhooks w WHERE w.id = $1 AND w.org_id = $2`, [id, orgId]);
  return rows[0] ?? null;
}

export async function deleteWebhook(pool: Pool, id: string): Promise<void> {
  await pool.query('DELETE FROM webhooks WHERE id = $1', [id]);
}

/** H8: one row per attempt, oldest first. */
export async function listDeliveries(pool: Pool, webhookId: string, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<{
    id: string; seq: number; webhook_event_id: string; event_type: string; status_code: number | null; created_at: Date;
  }>(
    `SELECT d.id, d.seq, d.webhook_event_id, e.event_type, d.status_code, d.created_at
       FROM webhook_deliveries d JOIN webhook_events e ON e.id = d.webhook_event_id
      WHERE d.webhook_id = $1 AND ${KEYSET('d')}`,
    [webhookId, ...keyset(after, limit)],
  );
  return rows;
}

/**
 * H3, H5, H7, AD12: write one outbox row per subscribed webhook, inside the
 * caller's transaction, so the events commit (or roll back) with the action
 * that caused them and are never written twice. Owner-scope webhooks get every
 * subscribed type; lead-scope webhooks only events whose team is in a subtree
 * their creator leads right now. The body is built once, here, so every retry
 * sends the same bytes and the same id. `data` must already be free of ticket codes.
 */
export async function fireWebhooks(tx: Tx, eventId: string, items: { type: EventType; data: unknown }[]): Promise<void> {
  if (items.length === 0) return;
  const ev = await tx.query<{ org_id: string; team_id: string | null }>('SELECT org_id, team_id FROM events WHERE id = $1', [eventId]);
  const event = ev.rows[0];
  if (!event) return;
  const { rows: hooks } = await tx.query<{ id: string; events: string[]; scope: string; created_by: string | null }>(
    // D86: KEY SHARE so a concurrent DELETE either finishes first (row skipped) or waits for us; never an FK error.
    `SELECT id, events, scope, created_by FROM webhooks WHERE org_id = $1 AND events && $2::text[]
      ORDER BY id COLLATE "C" FOR KEY SHARE`,
    [event.org_id, [...new Set(items.map((i) => i.type))]],
  );
  const receivers = [];
  for (const h of hooks) {
    if (h.scope === 'owner') receivers.push(h);
    else if (h.created_by && event.team_id && (await ledTeamIds(tx, event.org_id, h.created_by)).includes(event.team_id)) receivers.push(h);
  }
  const rows: { id: string; webhookId: string; type: string; body: string }[] = [];
  const createdAt = new Date().toISOString();
  for (const item of items) {
    for (const h of receivers.filter((r) => r.events.includes(item.type))) {
      const id = newId();
      rows.push({ id, webhookId: h.id, type: item.type, body: JSON.stringify({ id, type: item.type, created_at: createdAt, data: item.data }) });
    }
  }
  if (rows.length === 0) return;
  await tx.query(
    `INSERT INTO webhook_events (id, webhook_id, event_type, payload_json)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[])`,
    [rows.map((r) => r.id), rows.map((r) => r.webhookId), rows.map((r) => r.type), rows.map((r) => r.body)],
  );
}
