import { withTx, type Pool, type Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import type { AuthUser } from '../http/auth.js';
import { isId, newId } from '../ids.js';
import { canSeeEvent, findAccess } from './access.js';
import { attachItems, findOrder, orderTickets, type OrderRow } from './orderQueries.js';
import { issueTickets } from './orders.js';
import { promoteWaitlist } from './waitlist.js';
import { fireWebhooks } from './webhooks.js';
import { serializeAttendee, serializeOrder } from '../http/serializers.js';

/** P1: the mock processor's two known cards. */
export const SUCCESS_CARD = '4242424242424242';
export const DECLINE_CARD = '4000000000000002';

const notFound = () => new AppError('not_found', 'Not found');
const badState = () => new AppError('invalid_order_state', 'Order is not pending');

/**
 * V1, V2: the buyer may act; an owner or staff member of the event's org who
 * can see the event may only look (403 on pay or cancel); anyone else gets 404.
 */
export async function loadOrderFor(
  db: Pool,
  orderId: unknown,
  userId: string,
  action: 'view' | 'act',
): Promise<OrderRow> {
  const order = isId(orderId) ? await findOrder(db, orderId) : null;
  if (!order) throw notFound();
  if (order.user_id === userId) return order;
  // AD9: org members who cannot see the event get 404, exactly like outsiders.
  const a = await findAccess(db, order.org_id, userId);
  if (!a) throw notFound();
  const { rows } = await db.query<{ team_id: string | null }>('SELECT team_id FROM events WHERE id = $1', [
    order.event_id,
  ]);
  if (!canSeeEvent(a, rows[0]?.team_id ?? null)) throw notFound();
  if (action === 'act') throw new AppError('forbidden', 'Only the buyer can do this');
  return order;
}

type Locked = { order: OrderRow; expired: boolean };
/** Pay shares the ticket types; cancel updates them because it promotes the waitlist (W4). */
type TicketTypeLock = 'FOR SHARE' | 'FOR UPDATE';

/**
 * Global lock order: event (KEY SHARE, so cancellation cannot interleave), then
 * the order's ticket types (SHARE, in byte order of id), then the order.
 * Holding the ticket types means order creation cannot count this hold as
 * expired and resell its stock while this pay is still deciding. Expiry is
 * judged in a later statement, so the clock is read after every lock is held.
 */
async function lockOrder(tx: Tx, order: OrderRow, ttLock: TicketTypeLock): Promise<Locked> {
  await tx.query('SELECT 1 FROM events WHERE id = $1 FOR KEY SHARE', [order.event_id]);
  // ttLock is one of two fixed strings chosen in code.
  await tx.query(
    `SELECT 1 FROM ticket_types
      WHERE id IN (SELECT ticket_type_id FROM order_items WHERE order_id = $1)
      ORDER BY id COLLATE "C" ${ttLock}`,
    [order.id],
  );
  await tx.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
  const { rows } = await tx.query<OrderRow & { expired: boolean }>(
    `SELECT o.*, (o.status = 'pending' AND o.expires_at <= statement_timestamp()) AS expired
       FROM orders o WHERE o.id = $1`,
    [order.id],
  );
  const row = rows[0] as OrderRow & { expired: boolean };
  return { order: row, expired: row.expired };
}

/** X1: flip an overdue pending order to expired. Its holds already stopped counting at expires_at. */
async function markExpired(tx: Tx, orderId: string): Promise<void> {
  await tx.query(`UPDATE orders SET status = 'expired' WHERE id = $1 AND status = 'pending'`, [orderId]);
}

/**
 * Run fn on a locked, pending, unexpired order. An overdue order is marked
 * expired and committed before the 409, so the state change is not lost.
 */
async function withPendingOrder<T>(
  pool: Pool,
  order: OrderRow,
  ttLock: TicketTypeLock,
  fn: (tx: Tx, o: OrderRow) => Promise<T>,
): Promise<T> {
  const result = await withTx(pool, async (tx) => {
    const locked = await lockOrder(tx, order, ttLock);
    if (locked.expired) {
      await markExpired(tx, order.id);
      return { expired: true as const };
    }
    if (locked.order.status !== 'pending') throw badState();
    return { expired: false as const, value: await fn(tx, locked.order) };
  });
  if (result.expired) throw badState();
  return result.value;
}

/** P1-P5: 402 leaves the order pending; success issues tickets and one payment ledger entry. */
export function payOrder(pool: Pool, order: OrderRow, buyer: AuthUser, card: string) {
  return withPendingOrder(pool, order, 'FOR SHARE', async (tx, o) => {
    if (card === DECLINE_CARD) throw new AppError('payment_declined', 'Payment was declined');
    const { rows } = await tx.query<OrderRow>(
      `UPDATE orders o SET status = 'paid', card_last4 = $2 WHERE o.id = $1
       RETURNING o.id, o.seq, o.org_id, o.user_id, o.event_id, o.total_cents, o.status, o.expires_at,
                 o.card_last4, o.created_at`,
      [o.id, card.slice(-4)],
    );
    const [paid] = await attachItems(tx, rows);
    const tickets = await issueTickets(tx, { orderId: o.id, eventId: o.event_id, buyer, items: paid!.items });
    await tx.query(
      `INSERT INTO ledger_entries (id, org_id, order_id, type, amount_cents) VALUES ($1, $2, $3, 'payment', $4)`,
      [newId(), o.org_id, o.id, o.total_cents],
    );
    await fireWebhooks(tx, o.event_id, [
      { type: 'order.paid', data: { order: serializeOrder(paid!), tickets: tickets.map(serializeAttendee) } },
    ]);
    return { order: paid!, tickets };
  });
}

/** X2, W4: cancelling a pending order releases its hold at once and promotes the waitlist. */
export function cancelOrder(pool: Pool, order: OrderRow, holdSeconds: number) {
  return withPendingOrder(pool, order, 'FOR UPDATE', async (tx, o) => {
    const { rows } = await tx.query<OrderRow>(
      `UPDATE orders o SET status = 'cancelled' WHERE o.id = $1
       RETURNING o.id, o.seq, o.org_id, o.user_id, o.event_id, o.total_cents, o.status, o.expires_at,
                 o.card_last4, o.created_at`,
      [o.id],
    );
    const [cancelled] = await attachItems(tx, rows);
    for (const item of cancelled!.items) await promoteWaitlist(tx, item.ticket_type_id, holdSeconds);
    return cancelled!;
  });
}

export async function orderWithTickets(pool: Pool, order: OrderRow) {
  const [withItems] = await attachItems(pool, [order]);
  return { order: withItems!, tickets: await orderTickets(pool, order.id) };
}
