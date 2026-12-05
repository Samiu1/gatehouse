import { withTx, type Pool, type Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { isId, newId } from '../ids.js';
import { consumedSql } from './inventory.js';
import { serializeAttendee, serializeOrder, type OrderShape, type TicketShape } from '../http/serializers.js';
import { newTicketCode } from './orders.js';
import { fireWebhooks } from './webhooks.js';

const notFound = () => new AppError('not_found', 'Not found');

interface PromotionState {
  event_id: string;
  org_id: string;
  price_cents: number;
  free: number;
  open: boolean;
}

/**
 * W4-W6: hand each free unit of this ticket type to the next person in line
 * (oldest first, by seq): remove their entry and give them a 1-ticket order
 * held for holdSeconds (paid with its ticket if free). Only while the event is
 * published and has not started. The caller holds the event (KEY SHARE or
 * stronger) and this ticket type FOR UPDATE, so promotions never overlap.
 * Returns how many people were promoted. waitlist.promoted fires with Phase 8.
 */
export async function promoteWaitlist(tx: Tx, ticketTypeId: string, holdSeconds: number): Promise<number> {
  const waiting = await tx.query('SELECT 1 FROM waitlist_entries WHERE ticket_type_id = $1 LIMIT 1', [ticketTypeId]);
  if (!waiting.rowCount) return 0;
  const { rows } = await tx.query<PromotionState>(
    `SELECT e.id AS event_id, e.org_id, tt.price_cents, (tt.quantity - ${consumedSql('tt.id')})::int AS free,
            (e.status = 'published' AND statement_timestamp() < e.starts_at) AS open
       FROM ticket_types tt JOIN events e ON e.id = tt.event_id WHERE tt.id = $1`,
    [ticketTypeId],
  );
  const state = rows[0];
  if (!state || !state.open) return 0;
  if (state.free <= 0) return 0;
  const { rows: buyers } = await tx.query<{ id: string; email: string; name: string }>(
    `WITH first AS (
       DELETE FROM waitlist_entries WHERE id IN (
         SELECT id FROM waitlist_entries WHERE ticket_type_id = $1 ORDER BY seq LIMIT $2)
       RETURNING user_id, seq)
     SELECT u.id, u.email, u.name FROM first JOIN users u ON u.id = first.user_id ORDER BY first.seq`,
    [ticketTypeId, state.free],
  );
  if (buyers.length > 0) await insertPromotedOrders(tx, ticketTypeId, state, buyers, holdSeconds);
  return buyers.length;
}

/**
 * W4 in bulk: one statement each for orders, items and (free types) tickets, in
 * line order (seq follows insertion). Same shapes as insertOrder: pending with
 * the hold, or paid at once with its ticket and no ledger entry when free.
 */
async function insertPromotedOrders(
  tx: Tx,
  ticketTypeId: string,
  state: PromotionState,
  buyers: { id: string; email: string; name: string }[],
  holdSeconds: number,
): Promise<void> {
  const free = state.price_cents === 0;
  const orderIds = buyers.map(() => newId());
  const { rows: orders } = await tx.query<Omit<OrderShape, 'items'>>(
    `INSERT INTO orders (id, org_id, event_id, user_id, total_cents, status, expires_at)
     SELECT u.id, $1, $2, u.uid, $3, $4,
            CASE WHEN $4 = 'pending' THEN statement_timestamp() + make_interval(secs => $5) END
       FROM unnest($6::text[], $7::text[]) WITH ORDINALITY AS u(id, uid, n) ORDER BY u.n
     RETURNING id, user_id, event_id, total_cents, status, expires_at, card_last4, created_at`,
    [state.org_id, state.event_id, state.price_cents, free ? 'paid' : 'pending', holdSeconds, orderIds,
      buyers.map((b) => b.id)],
  );
  await tx.query(
    `INSERT INTO order_items (id, order_id, ticket_type_id, quantity, unit_price_cents)
     SELECT u.id, u.oid, $1, 1, $2 FROM unnest($3::text[], $4::text[]) AS u(id, oid)`,
    [ticketTypeId, state.price_cents, buyers.map(() => newId()), orderIds],
  );
  const tickets = free
    ? (
        await tx.query<TicketShape>(
          `INSERT INTO tickets (id, event_id, order_id, ticket_type_id, holder_email, holder_email_lower,
                                holder_name, price_cents, code)
           SELECT u.id, $1, u.oid, $2, u.email, lower(u.email), u.name, 0, u.code
             FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) WITH ORDINALITY
                  AS u(id, oid, email, name, code, n) ORDER BY u.n
           RETURNING id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, status, checked_in_at, created_at`,
          [state.event_id, ticketTypeId, buyers.map(() => newId()), orderIds, buyers.map((b) => b.email),
            buyers.map((b) => b.name), buyers.map(() => newTicketCode())],
        )
      ).rows
    : [];
  await firePromotions(tx, state, ticketTypeId, orders, tickets);
}

/** W4, H2: waitlist.promoted for each promoted order, plus order.paid when it was free. No ticket codes. */
async function firePromotions(
  tx: Tx,
  state: PromotionState,
  ticketTypeId: string,
  orders: Omit<OrderShape, 'items'>[],
  tickets: TicketShape[],
): Promise<void> {
  const items = [{ ticket_type_id: ticketTypeId, quantity: 1, unit_price_cents: state.price_cents }];
  await fireWebhooks(
    tx,
    state.event_id,
    orders.flatMap((o) => {
      const order = serializeOrder({ ...o, items });
      const own = tickets.filter((t) => t.order_id === o.id).map(serializeAttendee);
      return [
        { type: 'waitlist.promoted' as const, data: { order } },
        ...(o.status === 'paid' ? [{ type: 'order.paid' as const, data: { order, tickets: own } }] : []),
      ];
    }),
  );
}

/** W2: 1-based, first come first served (seq is assigned under the ticket type lock). */
async function positionOf(tx: Tx, ticketTypeId: string, userId: string): Promise<number | null> {
  const { rows } = await tx.query<{ position: number }>(
    `SELECT (SELECT count(*) FROM waitlist_entries o WHERE o.ticket_type_id = w.ticket_type_id AND o.seq < w.seq)::int + 1
              AS position
       FROM waitlist_entries w WHERE w.ticket_type_id = $1 AND w.user_id = $2`,
    [ticketTypeId, userId],
  );
  return rows[0]?.position ?? null;
}

/**
 * The ticket type must belong to the event (404). Locks the event (KEY SHARE,
 * so event cancellation cannot clear the list mid-request) and, when `lock`,
 * the ticket type FOR UPDATE: every waitlist change is serialized per type.
 */
async function loadTicketType(tx: Tx, eventId: unknown, ttId: unknown, lock: boolean) {
  if (!isId(eventId) || !isId(ttId)) throw notFound();
  const { rows } = await tx.query<{ status: string }>(
    `SELECT status FROM events WHERE id = $1 ${lock ? 'FOR KEY SHARE' : ''}`,
    [eventId],
  );
  const event = rows[0];
  const tt = await tx.query(`SELECT 1 FROM ticket_types WHERE id = $1 AND event_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [
    ttId,
    eventId,
  ]);
  if (!event || !tt.rowCount) throw notFound();
  return { status: event.status, ttId };
}

/** W1: 404 unpublished, 409 sales_closed (started), 409 not_sold_out, 409 already_on_waitlist. */
export async function joinWaitlist(
  tx: Tx,
  q: { eventId: unknown; ttId: unknown; userId: string; holdSeconds: number },
  validate: () => void,
): Promise<number> {
  const t = await loadTicketType(tx, q.eventId, q.ttId, true);
  if (t.status !== 'published') throw notFound();
  validate();
  // D73: already on the list is 409 before any promotion can take the caller off it.
  if ((await positionOf(tx, t.ttId, q.userId)) !== null) {
    throw new AppError('already_on_waitlist', 'Already on the waitlist');
  }
  await promoteWaitlist(tx, t.ttId, q.holdSeconds);
  const { rows } = await tx.query<{ free: number; started: boolean }>(
    `SELECT (tt.quantity - ${consumedSql('tt.id')})::int AS free, statement_timestamp() >= e.starts_at AS started
       FROM ticket_types tt JOIN events e ON e.id = tt.event_id WHERE tt.id = $1`,
    [t.ttId],
  );
  const state = rows[0] as { free: number; started: boolean };
  if (state.started) throw new AppError('sales_closed', 'The event has started');
  if (state.free > 0) throw new AppError('not_sold_out', 'Tickets are still available');
  const inserted = await tx.query(
    `INSERT INTO waitlist_entries (id, ticket_type_id, user_id) VALUES ($1, $2, $3)
     ON CONFLICT (ticket_type_id, user_id) DO NOTHING`,
    [newId(), t.ttId, q.userId],
  );
  if (!inserted.rowCount) throw new AppError('already_on_waitlist', 'Already on the waitlist');
  return (await positionOf(tx, t.ttId, q.userId)) as number;
}

/** W3: 404 if not on the list. */
export async function leaveWaitlist(tx: Tx, eventId: unknown, ttId: unknown, userId: string, validate: () => void) {
  const t = await loadTicketType(tx, eventId, ttId, true);
  const { rowCount } = await tx.query('DELETE FROM waitlist_entries WHERE ticket_type_id = $1 AND user_id = $2', [
    t.ttId,
    userId,
  ]);
  if (!rowCount) throw notFound();
  validate();
}

/** W3: the caller's position, or 404. */
export async function waitlistPosition(tx: Tx, eventId: unknown, ttId: unknown, userId: string): Promise<number> {
  const t = await loadTicketType(tx, eventId, ttId, false);
  const position = await positionOf(tx, t.ttId, userId);
  if (position === null) throw notFound();
  return position;
}

/**
 * W4-W6 outside any request transaction: one transaction per waiting ticket
 * type (optionally only `ticketTypeIds`), event KEY SHARE then ticket type FOR
 * UPDATE. The sweeper uses skipLocked, so whoever holds them promotes for
 * itself; the order route waits, so its promotion commits even if the order
 * itself then fails as sold_out.
 */
export async function promoteWaiting(
  pool: Pool,
  holdSeconds: number,
  opts: { skipLocked: boolean; ticketTypeIds?: string[] },
): Promise<number> {
  const { rows } = await pool.query<{ tt_id: string; event_id: string }>(
    `SELECT tt.id AS tt_id, tt.event_id FROM ticket_types tt JOIN events e ON e.id = tt.event_id
      WHERE tt.id IN (SELECT DISTINCT ticket_type_id FROM waitlist_entries)
        AND e.status = 'published' AND e.starts_at > now()
        AND ($1::text[] IS NULL OR tt.id = ANY($1::text[]))
      ORDER BY tt.id COLLATE "C"`,
    [opts.ticketTypeIds ?? null],
  );
  const skip = opts.skipLocked ? 'SKIP LOCKED' : '';
  let promoted = 0;
  let firstError: unknown = null;
  for (const r of rows) {
    promoted += await withTx(pool, async (tx) => {
      const ev = await tx.query(`SELECT 1 FROM events WHERE id = $1 FOR KEY SHARE ${skip}`, [r.event_id]);
      if (!ev.rowCount) return 0;
      const tt = await tx.query(`SELECT 1 FROM ticket_types WHERE id = $1 FOR UPDATE ${skip}`, [r.tt_id]);
      if (!tt.rowCount) return 0;
      return promoteWaitlist(tx, r.tt_id, holdSeconds);
    }).catch((err: unknown) => {
      firstError ??= err;
      return 0;
    });
  }
  if (firstError) throw firstError;
  return promoted;
}

/** W4: before a buyer reads their orders, tickets or position, promote the lists they are on. */
export async function promoteForUser(pool: Pool, userId: string, holdSeconds: number): Promise<void> {
  const { rows } = await pool.query<{ ticket_type_id: string }>(
    'SELECT ticket_type_id FROM waitlist_entries WHERE user_id = $1',
    [userId],
  );
  if (rows.length === 0) return;
  await promoteWaiting(pool, holdSeconds, { skipLocked: false, ticketTypeIds: rows.map((r) => r.ticket_type_id) });
}
