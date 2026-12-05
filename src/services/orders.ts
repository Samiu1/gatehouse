import { randomBytes } from 'node:crypto';
import type { Pool, Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import type { OrderShape, TicketShape } from '../http/serializers.js';
import { newId } from '../ids.js';
import { consumedSql } from './inventory.js';
import { promoteWaitlist } from './waitlist.js';
import { fireWebhooks } from './webhooks.js';
import { serializeAttendee, serializeOrder } from '../http/serializers.js';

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
  const { rows } = await tx.query<{ org_id: string; status: string; starts_at: Date }>(
    'SELECT org_id, status, starts_at FROM events WHERE id = $1 FOR KEY SHARE',
    [eventId],
  );
  const event = rows[0];
  if (!event || event.status !== 'published') throw notFound();
  return event;
}

/**
 * O3, O4: every line must name a ticket type of this event and stay within its
 * max_per_order. Rows are matched by id, never by position.
 */
function checkLines(lines: OrderLine[], byId: Map<string, { max_per_order: number }>): void {
  if (lines.some((l) => !byId.has(l.ticket_type_id))) {
    throw new AppError('validation_error', 'Every ticket_type_id must belong to this event');
  }
  if (lines.some((l) => l.quantity > (byId.get(l.ticket_type_id) as { max_per_order: number }).max_per_order)) {
    throw new AppError('max_per_order_exceeded', 'Quantity exceeds max_per_order for a ticket type');
  }
}

/** The 400 checks without locks, for a reused key whose body differs (I3 precedence). */
export async function validateLines(db: Pool | Tx, eventId: string, lines: OrderLine[]): Promise<void> {
  const { rows } = await db.query<{ id: string; max_per_order: number }>(
    'SELECT id, max_per_order FROM ticket_types WHERE event_id = $1 AND id = ANY($2::text[])',
    [eventId, lines.map((l) => l.ticket_type_id)],
  );
  checkLines(lines, new Map(rows.map((r) => [r.id, r])));
}

/** O7: lock the requested ticket types in byte order of id (global lock order, locale independent). */
async function lockTicketTypes(tx: Tx, eventId: string, lines: OrderLine[]): Promise<Map<string, LockedTicketType>> {
  const { rows } = await tx.query<LockedTicketType>(
    `SELECT id, price_cents, max_per_order, quantity, sales_start, sales_end
       FROM ticket_types WHERE event_id = $1 AND id = ANY($2::text[])
      ORDER BY id COLLATE "C" FOR UPDATE`,
    [eventId, lines.map((l) => l.ticket_type_id)],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  checkLines(lines, byId);
  return byId;
}

/** O5: open on [sales_start, min(sales_end, starts_at)). */
function salesOpen(tt: LockedTicketType, startsAt: Date, now: Date): boolean {
  if (tt.sales_start && now < tt.sales_start) return false;
  if (tt.sales_end && now >= tt.sales_end) return false;
  return now < startsAt;
}

/**
 * O5, O6: one statement issued after the row locks gives the clock and the
 * consumption, so the sales window and stock are judged at the same instant
 * and every committed hold is seen.
 */
async function assertOpenAndInStock(
  tx: Tx,
  startsAt: Date,
  lines: OrderLine[],
  byId: Map<string, LockedTicketType>,
): Promise<void> {
  const { rows } = await tx.query<{ id: string; consumed: number; now: Date }>(
    `SELECT tt.id, ${consumedSql('tt.id')} AS consumed, statement_timestamp() AS now
       FROM ticket_types tt WHERE tt.id = ANY($1::text[])`,
    [lines.map((l) => l.ticket_type_id)],
  );
  const consumed = new Map(rows.map((r) => [r.id, r.consumed]));
  const now = (rows[0] as { now: Date }).now;
  // D15: sales_closed is checked for every line before any sold_out.
  if (!lines.every((l) => salesOpen(byId.get(l.ticket_type_id) as LockedTicketType, startsAt, now))) {
    throw new AppError('sales_closed', 'Sales are closed for a ticket type');
  }
  for (const l of lines) {
    const tt = byId.get(l.ticket_type_id) as LockedTicketType;
    if (tt.quantity - (consumed.get(tt.id) ?? 0) < l.quantity) {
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
  const byId = await lockTicketTypes(tx, input.eventId, input.lines);
  // W6: units freed by expired holds go to the waitlist before any public sale.
  for (const l of input.lines) await promoteWaitlist(tx, l.ticket_type_id, input.holdSeconds);
  await assertOpenAndInStock(tx, event.starts_at, input.lines, byId);

  const items = input.lines.map((l) => ({
    ...l,
    unit_price_cents: (byId.get(l.ticket_type_id) as LockedTicketType).price_cents,
  }));
  return insertOrder(tx, { orgId: event.org_id, eventId: input.eventId, buyer: input.buyer, items, holdSeconds: input.holdSeconds });
}

/**
 * Insert an order and its items; a free order is paid at once with its tickets
 * (O9). Shared by order creation and waitlist promotion (W4). The caller holds
 * the event (KEY SHARE) and the ticket types (FOR UPDATE).
 */
export async function insertOrder(
  tx: Tx,
  input: { orgId: string; eventId: string; buyer: Buyer; items: OrderShape['items']; holdSeconds: number },
): Promise<{ order: OrderShape; tickets: TicketShape[] }> {
  const { items } = input;
  const event = { org_id: input.orgId };
  const total = items.reduce((sum, i) => sum + i.quantity * i.unit_price_cents, 0);
  const orderId = newId();
  const { rows } = await tx.query<Omit<OrderShape, 'items'>>(
    `INSERT INTO orders (id, org_id, event_id, user_id, total_cents, status, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6 = 'pending' THEN statement_timestamp() + make_interval(secs => $7) END)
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
  if (total === 0) {
    await fireWebhooks(tx, input.eventId, [
      { type: 'order.paid', data: { order: serializeOrder(order), tickets: tickets.map(serializeAttendee) } },
    ]);
  }
  return { order, tickets };
}
