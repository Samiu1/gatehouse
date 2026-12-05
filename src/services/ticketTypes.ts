import { withTx, type Pool, type Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { newId } from '../ids.js';
import { assertNotCancelled, getEvent } from './events.js';
import { consumedSql } from './inventory.js';

export interface TicketTypeFields {
  name: string;
  price_cents: number;
  quantity: number;
  max_per_order: number;
  sales_start: Date | null;
  sales_end: Date | null;
}

export type TicketTypeRow = TicketTypeFields & {
  id: string;
  event_id: string;
  created_at: Date;
  consumed: number;
  /** W6: people waiting; units they are owed are not on public sale. */
  waiting: number;
};

const SELECT = `SELECT tt.id, tt.event_id, tt.name, tt.price_cents, tt.quantity, tt.max_per_order,
  tt.sales_start, tt.sales_end, tt.created_at, ${consumedSql('tt.id')} AS consumed,
  (SELECT count(*) FROM waitlist_entries w WHERE w.ticket_type_id = tt.id)::int AS waiting
  FROM ticket_types tt`;

function assertSalesWindow(f: TicketTypeFields): void {
  if (f.sales_start && f.sales_end && f.sales_start >= f.sales_end) {
    throw new AppError('validation_error', 'sales_start must be before sales_end');
  }
}

/** E7, E12: one query for all of an event's ticket types with their consumption. */
export async function listTicketTypes(db: Pool | Tx, eventId: string): Promise<TicketTypeRow[]> {
  const { rows } = await db.query<TicketTypeRow>(
    `${SELECT} WHERE tt.event_id = $1 ORDER BY tt.created_at, tt.seq`,
    [eventId],
  );
  return rows;
}

async function getTicketType(tx: Tx, ttId: string): Promise<TicketTypeRow> {
  const { rows } = await tx.query<TicketTypeRow>(`${SELECT} WHERE tt.id = $1`, [ttId]);
  if (!rows[0]) throw new AppError('not_found', 'Not found');
  return rows[0];
}

/** T1, E10: the event is share-locked so it cannot be cancelled underneath the insert. */
export async function createTicketType(pool: Pool, eventId: string, f: TicketTypeFields): Promise<TicketTypeRow> {
  assertSalesWindow(f);
  return withTx(pool, async (tx) => {
    const event = await getEvent(tx, eventId, 'FOR SHARE');
    assertNotCancelled(event.status);
    const id = newId();
    await tx.query(
      `INSERT INTO ticket_types (id, event_id, name, price_cents, quantity, max_per_order, sales_start, sales_end)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, eventId, f.name, f.price_cents, f.quantity, f.max_per_order, f.sales_start, f.sales_end],
    );
    return getTicketType(tx, id);
  });
}

/**
 * T5: lock event then ticket type (global lock order), then count consumption
 * in a fresh statement so holds committed while waiting are included.
 */
export async function updateTicketType(
  pool: Pool,
  eventId: string,
  ttId: string,
  patch: Partial<TicketTypeFields>,
): Promise<TicketTypeRow> {
  return withTx(pool, async (tx) => {
    const event = await getEvent(tx, eventId, 'FOR SHARE');
    await tx.query('SELECT id FROM ticket_types WHERE id = $1 FOR UPDATE', [ttId]);
    const current = await getTicketType(tx, ttId);
    const next: TicketTypeFields = { ...current, ...patch };
    assertSalesWindow(next);
    assertNotCancelled(event.status);
    if (patch.quantity !== undefined && patch.quantity < current.consumed) {
      throw new AppError('quantity_below_sold', 'Quantity is below the number sold or held');
    }
    await tx.query(
      `UPDATE ticket_types SET name = $2, price_cents = $3, quantity = $4, max_per_order = $5,
              sales_start = $6, sales_end = $7
        WHERE id = $1`,
      [ttId, next.name, next.price_cents, next.quantity, next.max_per_order, next.sales_start, next.sales_end],
    );
    return { ...next, id: ttId, event_id: eventId, created_at: current.created_at, consumed: current.consumed, waiting: current.waiting };
  });
}
