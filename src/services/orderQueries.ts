import type { Pool, Tx } from '../db/pool.js';
import type { Cursor } from '../http/pagination.js';
import type { OrderShape, TicketShape } from '../http/serializers.js';
import { eventVisibleSql, visibleTeamsParam, type Access } from './access.js';

export type OrderRow = Omit<OrderShape, 'items'> & { org_id: string; seq: number };
export type TicketRow = TicketShape & { seq: number };

export const ORDER_COLS = `o.id, o.seq, o.org_id, o.user_id, o.event_id, o.total_cents, o.status,
  o.expires_at, o.card_last4, o.created_at`;
const TICKET_COLS = `t.id, t.seq, t.order_id, t.event_id, t.ticket_type_id, t.holder_email, t.holder_name,
  t.code, t.status, t.checked_in_at, t.created_at`;
const KEYSET = (alias: string) =>
  `($2::timestamptz IS NULL OR (${alias}.created_at, ${alias}.seq) > ($2::timestamptz, $3::bigint))
   ORDER BY ${alias}.created_at, ${alias}.seq LIMIT $4`;
const keyset = (after: Cursor | null, limit: number) => [after?.createdAt ?? null, after?.seq ?? 0, limit + 1];

/** One query for the items of many orders (no N+1). Items sorted by ticket type id, as created. */
export async function attachItems<T extends { id: string }>(db: Pool | Tx, orders: T[]) {
  const { rows } = await db.query<{ order_id: string } & OrderShape['items'][number]>(
    `SELECT order_id, ticket_type_id, quantity, unit_price_cents FROM order_items
      WHERE order_id = ANY($1::text[]) ORDER BY order_id, ticket_type_id COLLATE "C"`,
    [orders.map((o) => o.id)],
  );
  return orders.map((o) => ({ ...o, items: rows.filter((r) => r.order_id === o.id) }));
}

export async function findOrder(db: Pool | Tx, orderId: string, lock = ''): Promise<OrderRow | null> {
  const { rows } = await db.query<OrderRow>(`SELECT ${ORDER_COLS} FROM orders o WHERE o.id = $1 ${lock}`, [orderId]);
  return rows[0] ?? null;
}

export async function orderTickets(db: Pool | Tx, orderId: string): Promise<TicketRow[]> {
  const { rows } = await db.query<TicketRow>(
    `SELECT ${TICKET_COLS} FROM tickets t WHERE t.order_id = $1 ORDER BY t.created_at, t.seq`,
    [orderId],
  );
  return rows;
}

/** V3: one keyset page of the caller's own orders. Teams never apply to buyers. Fetches limit + 1. */
export async function listUserOrders(db: Pool, userId: string, limit: number, after: Cursor | null) {
  const { rows } = await db.query<OrderRow>(
    `SELECT ${ORDER_COLS} FROM orders o WHERE o.user_id = $1 AND ${KEYSET('o')}`,
    [userId, ...keyset(after, limit)],
  );
  return attachItems(db, rows);
}

/** V3, AD10: one keyset page of an org's orders, only for events the caller can see. Fetches limit + 1. */
export async function listOrgOrders(db: Pool, a: Access, limit: number, after: Cursor | null) {
  const { rows } = await db.query<OrderRow>(
    `SELECT ${ORDER_COLS} FROM orders o JOIN events e ON e.id = o.event_id
      WHERE o.org_id = $1 AND ${eventVisibleSql('e', '$5')} AND ${KEYSET('o')}`,
    [a.orgId, ...keyset(after, limit), visibleTeamsParam(a)],
  );
  return attachItems(db, rows);
}

/** V3: tickets held under the caller's email, any order or comp. Fetches limit + 1. */
export async function listHeldTickets(db: Pool, emailLower: string, limit: number, after: Cursor | null) {
  const { rows } = await db.query<TicketRow>(
    `SELECT ${TICKET_COLS} FROM tickets t WHERE t.holder_email_lower = $1 AND ${KEYSET('t')}`,
    [emailLower, ...keyset(after, limit)],
  );
  return rows;
}
