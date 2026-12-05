import { withTx, type Pool, type Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { newId } from '../ids.js';
import { serializeEvent, serializeOrder, serializeRefund } from '../http/serializers.js';
import { getEvent } from './events.js';
import { attachItems, ORDER_COLS, type OrderRow } from './orderQueries.js';
import type { RefundRow } from './refunds.js';
import { fireWebhooks } from './webhooks.js';

interface VoidedGroup {
  order_id: string;
  amount: number;
}

/**
 * X3, step 3: void every live ticket of the event (checked-in and comp too) and
 * refund each paid order for the tickets it still had: one refund record, and
 * one refund ledger entry when the amount is above 0. Returns nothing; all in SQL.
 */
async function voidAndRefund(tx: Tx, eventId: string, orgId: string): Promise<RefundRow[]> {
  const { rows } = await tx.query<VoidedGroup & { ticket_ids: string[] }>(
    `WITH voided AS (
       UPDATE tickets SET status = 'void' WHERE event_id = $1 AND status <> 'void'
       RETURNING id, order_id, price_cents)
     SELECT v.order_id, array_agg(v.id ORDER BY v.id COLLATE "C") AS ticket_ids, sum(v.price_cents)::bigint AS amount
       FROM voided v JOIN orders o ON o.id = v.order_id
      WHERE o.status IN ('paid', 'partially_refunded')
      GROUP BY v.order_id`,
    [eventId],
  );
  const paidRefunds: RefundRow[] = [];
  for (const g of rows) {
    const refund = await tx.query<RefundRow>(
      `INSERT INTO refunds (id, org_id, order_id, ticket_ids, amount_cents) VALUES ($1, $2, $3, $4, $5)
       RETURNING id, order_id, ticket_ids, amount_cents, created_at`,
      [newId(), orgId, g.order_id, g.ticket_ids, g.amount],
    );
    if (g.amount > 0) {
      await tx.query(
        `INSERT INTO ledger_entries (id, org_id, order_id, type, amount_cents) VALUES ($1, $2, $3, 'refund', $4)`,
        [newId(), orgId, g.order_id, g.amount],
      );
      paidRefunds.push(refund.rows[0] as RefundRow);
    }
  }
  return paidRefunds;
}

/**
 * X3: the event row is locked FOR UPDATE first. Order creation, pay, cancel and
 * refunds key-share it, so none of them can interleave with cancellation.
 * Pending orders are cancelled (or expired if already overdue), every paid
 * order ends refunded, the waitlist is cleared with no promotions, and the
 * event becomes cancelled. Fires one order.refunded per order refunded for
 * more than 0 (D80), then event.cancelled, in the same transaction (H5).
 */
export async function cancelEvent(pool: Pool, orgId: string, eventId: string, authorize: (tx: Tx) => Promise<void>) {
  return withTx(pool, async (tx) => {
    const event = await getEvent(tx, eventId, 'FOR UPDATE');
    await authorize(tx);
    if (event.status === 'cancelled') throw new AppError('event_cancelled', 'Event is already cancelled');
    await tx.query(
      `SELECT 1 FROM orders WHERE event_id = $1 AND status IN ('pending', 'paid', 'partially_refunded')
        ORDER BY id COLLATE "C" FOR UPDATE`,
      [eventId],
    );
    await tx.query(
      `UPDATE orders SET status = CASE WHEN expires_at <= statement_timestamp() THEN 'expired' ELSE 'cancelled' END
        WHERE event_id = $1 AND status = 'pending'`,
      [eventId],
    );
    const refunds = await voidAndRefund(tx, eventId, orgId);
    await tx.query(
      `UPDATE orders SET status = 'refunded' WHERE event_id = $1 AND status IN ('paid', 'partially_refunded')`,
      [eventId],
    );
    await tx.query(
      'DELETE FROM waitlist_entries WHERE ticket_type_id IN (SELECT id FROM ticket_types WHERE event_id = $1)',
      [eventId],
    );
    await tx.query(`UPDATE events SET status = 'cancelled' WHERE id = $1`, [eventId]);
    const cancelled = await getEvent(tx, eventId);
    const orders = await tx.query<OrderRow>(`SELECT ${ORDER_COLS} FROM orders o WHERE o.id = ANY($1::text[])`, [
      refunds.map((r) => r.order_id),
    ]);
    const byId = new Map((await attachItems(tx, orders.rows)).map((o) => [o.id, o]));
    await fireWebhooks(tx, eventId, [
      ...refunds.map((r) => ({
        type: 'order.refunded' as const,
        data: { order: serializeOrder(byId.get(r.order_id)!), refund: serializeRefund(r) },
      })),
      { type: 'event.cancelled' as const, data: { event: serializeEvent(cancelled) } },
    ]);
    return cancelled;
  });
}
