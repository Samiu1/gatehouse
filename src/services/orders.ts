import { randomBytes } from 'node:crypto';
import type { Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import type { OrderShape, TicketShape } from '../http/serializers.js';
import { newId } from '../ids.js';
import { consumedSql } from './inventory.js';

/** One merged line per ticket type, sorted by id (O4, I2). */
export interface OrderLine {
  ticket_type_id: string;
  quantity: number;
}

export interface Buyer {
  id: string;
  email: string;
  name: string;
}

interface LockedTicketType {
  id: string;
  price_cents: number;
  max_per_order: number;
  quantity: number;
  sales_start: Date | null;
  sales_end: Date | null;
}

/** P5: 24 random bytes (192 bits), not guessable or sequential. */
export const newTicketCode = () => randomBytes(24).toString('base64url');

const notFound = () => new AppError('not_found', 'Not found');

/** Merge lines per ticket type and sort by id, so line order and splitting don't matter. */
export function mergeLines(lines: OrderLine[]): OrderLine[] {
  const totals = new Map<string, number>();
  for (const l of lines) totals.set(l.ticket_type_id, (totals.get(l.ticket_type_id) ?? 0) + l.quantity);
  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([ticket_type_id, quantity]) => ({ ticket_type_id, quantity }));
}

/**
 * O2: the event row is key-share locked so it cannot be cancelled or
 * unpublished while this order is being placed.
 */
async function lockPublishedEvent(tx: Tx, eventId: string) {
  const { rows } = await tx.query<{ org_id: string; status: string; starts_at: Date; now: Date }>(
    'SELECT org_id, status, starts_at, now() AS now FROM events WHERE id = $1 FOR KEY SHARE',
    [eventId],
  );
  const event = rows[0];
  if (!event || event.status !== 'published') throw notFound();
  return event;
}

/** O3, O7: lock the requested ticket types in id order (global lock order). */
async function lockTicketTypes(tx: Tx, eventId: string, lines: OrderLine[]): Promise<LockedTicketType[]> {
  const ids = lines.map((l) => l.ticket_type_id);
  const { rows } = await tx.query<LockedTicketType>(
    `SELECT id, price_cents, max_per_order, quantity, sales_start, sales_end
       FROM ticket_types WHERE event_id = $1 AND id = ANY($2::text[])
      ORDER BY id FOR UPDATE`,
    [eventId, ids],
  );
  if (rows.length !== ids.length) {
    throw new AppError('validation_error', 'Every ticket_type_id must belong to this event');
  }
  return rows;
}

/** O5: open on [sales_start, min(sales_end, starts_at)). */
function salesOpen(tt: LockedTicketType, startsAt: Date, now: Date): boolean {
  if (tt.sales_start && now < tt.sales_start) return false;
  if (tt.sales_end && now >= tt.sales_end) return false;
  return now < startsAt;
}

/** O6: consumption is read in a statement issued after the row locks, so it sees every committed hold. */
async function assertInStock(tx: Tx, tts: LockedTicketType[], lines: OrderLine[]): Promise<void> {
  const { rows } = await tx.query<{ id: string; consumed: number }>(
    `SELECT tt.id, ${consumedSql('tt.id')} AS consumed FROM ticket_types tt WHERE tt.id = ANY($1::text[])`,
    [tts.map((t) => t.id)],
  );
  const consumed = new Map(rows.map((r) => [r.id, r.consumed]));
  for (const [i, tt] of tts.entries()) {
    if (tt.quantity - (consumed.get(tt.id) ?? 0) < (lines[i] as OrderLine).quantity) {
      throw new AppError('sold_out', 'Not enough tickets left');
    }
  }
}

/** O9, P3, P5: one ticket per unit, holder defaults to the buyer, price snapshot per ticket. */
export async function issueTickets(
  tx: Tx,
  o: { orderId: string; eventId: string; buyer: Buyer; items: OrderShape['items'] },
): Promise<TicketShape[]> {
  const units = o.items.flatMap((i) => Array.from({ length: i.quantity }, () => i));
  const { rows } = await tx.query<TicketShape & { seq: number }>(
    `INSERT INTO tickets (id, event_id, order_id, ticket_type_id, holder_email, holder_email_lower,
                          holder_name, price_cents, code)
     SELECT u.id, $1, $2, u.tt, $3, $4, $5, u.price, u.code
       FROM unnest($6::text[], $7::text[], $8::bigint[], $9::text[]) WITH ORDINALITY AS u(id, tt, price, code, n)
      ORDER BY u.n
     RETURNING id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, status,
               checked_in_at, created_at, seq`,
    [
      o.eventId, o.orderId, o.buyer.email, o.buyer.email.toLowerCase(), o.buyer.name,
      units.map(() => newId()), units.map((u) => u.ticket_type_id), units.map((u) => u.unit_price_cents),
      units.map(() => newTicketCode()),
    ],
  );
  // RETURNING order is not guaranteed; seq follows insertion order.
  return rows.sort((a, b) => a.seq - b.seq);
}

/**
 * O1-O9 inside the caller's transaction (which also holds the idempotency key).
 * Lock order: event, then ticket types by id. Check order: 404, 400, 409 sales_closed, 409 sold_out.
 */
export async function createOrder(
  tx: Tx,
  input: { eventId: string; buyer: Buyer; lines: OrderLine[]; holdSeconds: number },
): Promise<{ order: OrderShape; tickets: TicketShape[] }> {
  const event = await lockPublishedEvent(tx, input.eventId);
  const tts = await lockTicketTypes(tx, input.eventId, input.lines);
  input.lines.forEach((l, i) => {
    if (l.quantity > (tts[i] as LockedTicketType).max_per_order) {
      throw new AppError('max_per_order_exceeded', 'Quantity exceeds max_per_order for a ticket type');
    }
  });
  if (!tts.every((tt) => salesOpen(tt, event.starts_at, event.now))) {
    throw new AppError('sales_closed', 'Sales are closed for a ticket type');
  }
  await assertInStock(tx, tts, input.lines);

  const items = input.lines.map((l, i) => ({ ...l, unit_price_cents: (tts[i] as LockedTicketType).price_cents }));
  const total = items.reduce((sum, i) => sum + i.quantity * i.unit_price_cents, 0);
  const orderId = newId();
  const { rows } = await tx.query<Omit<OrderShape, 'items'>>(
    `INSERT INTO orders (id, org_id, event_id, user_id, total_cents, status, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6 = 'pending' THEN now() + make_interval(secs => $7) END)
     RETURNING id, user_id, event_id, total_cents, status, expires_at, card_last4, created_at`,
    [orderId, event.org_id, input.eventId, input.buyer.id, total, total > 0 ? 'pending' : 'paid', input.holdSeconds],
  );
  await tx.query(
    `INSERT INTO order_items (id, order_id, ticket_type_id, quantity, unit_price_cents)
     SELECT u.id, $1, u.tt, u.q, u.p FROM unnest($2::text[], $3::text[], $4::int[], $5::bigint[]) AS u(id, tt, q, p)`,
    [orderId, items.map(() => newId()), items.map((i) => i.ticket_type_id), items.map((i) => i.quantity),
      items.map((i) => i.unit_price_cents)],
  );
  const order = { ...(rows[0] as Omit<OrderShape, 'items'>), items };
  // O9: free orders are paid at once with no ledger entry (amount would be 0).
  const tickets = total > 0 ? [] : await issueTickets(tx, { orderId, eventId: input.eventId, buyer: input.buyer, items });
  return { order, tickets };
}
