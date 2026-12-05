import type { Pool, Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { isId, newId } from '../ids.js';
import { promoteWaitlist } from './waitlist.js';
import { fireWebhooks } from './webhooks.js';
import { serializeOrder, serializeRefund } from '../http/serializers.js';
import { attachItems, findOrder, ORDER_COLS, type OrderRow } from './orderQueries.js';

export interface RefundRow {
  id: string;
  order_id: string;
  ticket_ids: string[];
  amount_cents: number;
  created_at: Date;
}

interface LockedTicket {
  id: string;
  status: 'valid' | 'checked_in' | 'void';
  price_cents: number;
  ticket_type_id: string;
}

const REFUNDABLE = ['paid', 'partially_refunded'];

/** R5: every id must be a ticket of this order, else 400 (checked before any 409). */
function assertInOrder(ticketIds: string[], tickets: { id: string }[]): void {
  const own = new Set(tickets.map((t) => t.id));
  if (ticketIds.some((id) => !isId(id) || !own.has(id))) {
    throw new AppError('validation_error', 'Every ticket must belong to this order');
  }
}

/** The 400 check without locks, for a reused key whose body differs (precedence before idempotency_conflict). */
export async function validateRefundTickets(db: Pool | Tx, orderId: string, ticketIds: string[]): Promise<void> {
  const order = await findOrder(db, orderId);
  if (!order || !REFUNDABLE.includes(order.status)) return;
  const { rows } = await db.query<{ id: string }>('SELECT id FROM tickets WHERE order_id = $1', [orderId]);
  assertInOrder(ticketIds, rows);
}

/**
 * Lock order (D61): event KEY SHARE (event cancellation takes it FOR UPDATE),
 * then the order, then its tickets by id. Voided tickets stop counting as
 * consumed, so their inventory is released in the same transaction (R3).
 */
async function lockForRefund(tx: Tx, order: OrderRow): Promise<{ order: OrderRow; tickets: LockedTicket[] }> {
  await tx.query('SELECT 1 FROM events WHERE id = $1 FOR KEY SHARE', [order.event_id]);
  // W4: released units promote the waitlist, which needs the ticket types FOR UPDATE (before the order).
  await tx.query(
    `SELECT 1 FROM ticket_types WHERE id IN (SELECT ticket_type_id FROM order_items WHERE order_id = $1)
      ORDER BY id COLLATE "C" FOR UPDATE`,
    [order.id],
  );
  const locked = (await findOrder(tx, order.id, 'FOR UPDATE')) as OrderRow;
  const { rows } = await tx.query<LockedTicket>(
    'SELECT id, status, price_cents, ticket_type_id FROM tickets WHERE order_id = $1 ORDER BY id COLLATE "C" FOR UPDATE',
    [order.id],
  );
  return { order: locked, tickets: rows };
}

/**
 * R2, R5 (D66): order state 409 first (pending, cancelled and expired orders
 * have no tickets, so every id would otherwise look foreign), then tickets of
 * another order 400, then already_refunded, then ticket_checked_in.
 * Any failure refunds nothing.
 */
function checkRefund(order: OrderRow, tickets: LockedTicket[], ticketIds: string[]): LockedTicket[] {
  if (!REFUNDABLE.includes(order.status)) {
    throw new AppError('invalid_order_state', 'Only paid or partially refunded orders can be refunded');
  }
  assertInOrder(ticketIds, tickets);
  const chosen = tickets.filter((t) => ticketIds.includes(t.id));
  if (chosen.some((t) => t.status === 'void')) throw new AppError('already_refunded', 'A ticket is already refunded');
  if (chosen.some((t) => t.status === 'checked_in')) {
    throw new AppError('ticket_checked_in', 'A checked-in ticket cannot be refunded');
  }
  return chosen;
}

/** R1-R4, R7: void the tickets, record the refund, one refund ledger entry if the amount is above 0. */
export async function refundTickets(
  tx: Tx,
  order: OrderRow,
  ticketIds: string[],
  authorize: () => Promise<void>,
  holdSeconds: number,
) {
  const locked = await lockForRefund(tx, order);
  await authorize();
  const chosen = checkRefund(locked.order, locked.tickets, ticketIds);
  const amount = chosen.reduce((sum, t) => sum + t.price_cents, 0);
  await tx.query(`UPDATE tickets SET status = 'void' WHERE id = ANY($1::text[])`, [ticketIds]);
  const allVoid = locked.tickets.every((t) => t.status === 'void' || ticketIds.includes(t.id));
  const { rows } = await tx.query<OrderRow>(
    `UPDATE orders o SET status = $2 WHERE o.id = $1 RETURNING ${ORDER_COLS}`,
    [order.id, allVoid ? 'refunded' : 'partially_refunded'],
  );
  const refund = await tx.query<RefundRow>(
    `INSERT INTO refunds (id, org_id, order_id, ticket_ids, amount_cents) VALUES ($1, $2, $3, $4, $5)
     RETURNING id, order_id, ticket_ids, amount_cents, created_at`,
    [newId(), order.org_id, order.id, [...ticketIds].sort(), amount],
  );
  if (amount > 0) {
    await tx.query(
      `INSERT INTO ledger_entries (id, org_id, order_id, type, amount_cents) VALUES ($1, $2, $3, 'refund', $4)`,
      [newId(), order.org_id, order.id, amount],
    );
  }
  for (const ttId of new Set(chosen.map((t) => t.ticket_type_id))) await promoteWaitlist(tx, ttId, holdSeconds);
  const [updated] = await attachItems(tx, rows);
  await fireWebhooks(tx, order.event_id, [
    { type: 'order.refunded', data: { order: serializeOrder(updated!), refund: serializeRefund(refund.rows[0] as RefundRow) } },
  ]);
  return { refund: refund.rows[0] as RefundRow, order: updated! };
}
