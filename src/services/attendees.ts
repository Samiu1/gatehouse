import { withTx, type Pool } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import type { Cursor } from '../http/pagination.js';
import { serializeAttendee, type TicketShape } from '../http/serializers.js';
import { fireWebhooks } from './webhooks.js';

const TICKET_COLS = `t.id, t.seq, t.order_id, t.event_id, t.ticket_type_id, t.holder_email, t.holder_name,
  t.code, t.status, t.checked_in_at, t.created_at`;

/**
 * K1-K3: one conditional UPDATE, so of two scanners with the same code exactly
 * one sees status 'valid'; the other waits on the row lock, re-reads it and
 * updates nothing. The event is key-share locked first (event cancellation
 * takes it FOR UPDATE), keeping the global lock order event -> tickets.
 */
export async function checkIn(pool: Pool, eventId: string, code: string): Promise<TicketShape> {
  return withTx(pool, async (tx) => {
    await tx.query('SELECT 1 FROM events WHERE id = $1 FOR KEY SHARE', [eventId]);
    const { rows } = await tx.query<TicketShape>(
      `UPDATE tickets t SET status = 'checked_in', checked_in_at = date_trunc('milliseconds', statement_timestamp())
        WHERE t.code = $1 AND t.event_id = $2 AND t.status = 'valid' RETURNING ${TICKET_COLS}`,
      [code, eventId],
    );
    if (rows[0]) {
      await fireWebhooks(tx, eventId, [{ type: 'ticket.checked_in', data: { ticket: serializeAttendee(rows[0]) } }]);
      return rows[0];
    }
    const found = await tx.query<{ status: string }>('SELECT status FROM tickets WHERE code = $1 AND event_id = $2', [
      code,
      eventId,
    ]);
    const status = found.rows[0]?.status;
    if (status === 'checked_in') throw new AppError('already_checked_in', 'Ticket is already checked in');
    if (status === 'void') throw new AppError('ticket_void', 'Ticket is void');
    throw new AppError('not_found', 'Not found');
  });
}

/** AT2: LIKE wildcards and the escape character itself are matched literally. */
export const escapeLike = (q: string): string => q.replace(/[\\%_]/g, '\\$&');

/** AT1, AT2: every status, oldest first, optional name or email substring. Fetches limit + 1. */
export async function listAttendees(pool: Pool, eventId: string, q: string | null, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<TicketShape & { seq: number }>(
    `SELECT ${TICKET_COLS} FROM tickets t
      WHERE t.event_id = $1
        AND ($5::text IS NULL OR t.holder_name ILIKE '%' || $5 || '%' ESCAPE '\\'
                             OR t.holder_email ILIKE '%' || $5 || '%' ESCAPE '\\')
        AND ($2::timestamptz IS NULL OR (t.created_at, t.seq) > ($2::timestamptz, $3::bigint))
      ORDER BY t.created_at, t.seq LIMIT $4`,
    [eventId, after?.createdAt ?? null, after?.seq ?? 0, limit + 1, q === null ? null : escapeLike(q)],
  );
  return rows;
}

export interface ExportRow {
  id: string;
  holder_email: string;
  holder_name: string;
  ticket_type: string;
  status: string;
  checked_in_at: Date | null;
}

/** CX1: every ticket of the event in every status, oldest first. */
export async function exportRows(pool: Pool, eventId: string): Promise<ExportRow[]> {
  const { rows } = await pool.query<ExportRow>(
    `SELECT t.id, t.holder_email, t.holder_name, tt.name AS ticket_type, t.status, t.checked_in_at
       FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id
      WHERE t.event_id = $1 ORDER BY t.created_at, t.seq`,
    [eventId],
  );
  return rows;
}
