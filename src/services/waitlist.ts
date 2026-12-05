import { withTx, type Pool, type Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { isId, newId } from '../ids.js';
import { consumedSql } from './inventory.js';
import { insertOrder } from './orders.js';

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
  let promoted = 0;
  for (; promoted < state.free; promoted++) {
    const next = await tx.query<{ id: string; email: string; name: string }>(
      `WITH first AS (
         DELETE FROM waitlist_entries WHERE id = (
           SELECT id FROM waitlist_entries WHERE ticket_type_id = $1 ORDER BY seq LIMIT 1)
         RETURNING user_id)
       SELECT u.id, u.email, u.name FROM first JOIN users u ON u.id = first.user_id`,
      [ticketTypeId],
    );
    const buyer = next.rows[0];
    if (!buyer) break;
    const items = [{ ticket_type_id: ticketTypeId, quantity: 1, unit_price_cents: state.price_cents }];
    await insertOrder(tx, { orgId: state.org_id, eventId: state.event_id, buyer, items, holdSeconds });
  }
  return promoted;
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
    `SELECT tt.id AS tt_id, tt.event_id FROM ticket_types tt
      WHERE tt.id IN (SELECT DISTINCT ticket_type_id FROM waitlist_entries)
        AND ($1::text[] IS NULL OR tt.id = ANY($1::text[]))
      ORDER BY tt.id COLLATE "C"`,
    [opts.ticketTypeIds ?? null],
  );
  const skip = opts.skipLocked ? 'SKIP LOCKED' : '';
  let promoted = 0;
  for (const r of rows) {
    promoted += await withTx(pool, async (tx) => {
      const ev = await tx.query(`SELECT 1 FROM events WHERE id = $1 FOR KEY SHARE ${skip}`, [r.event_id]);
      if (!ev.rowCount) return 0;
      const tt = await tx.query(`SELECT 1 FROM ticket_types WHERE id = $1 FOR UPDATE ${skip}`, [r.tt_id]);
      if (!tt.rowCount) return 0;
      return promoteWaitlist(tx, r.tt_id, holdSeconds);
    });
  }
  return promoted;
}
