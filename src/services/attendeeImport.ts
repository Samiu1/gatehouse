import type { Pool } from '../db/pool.js';
import { withTx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { charCount, EMAIL_MAX, EMAIL_PATTERN } from '../http/validate.js';
import { newId } from '../ids.js';
import { consumedSql } from './inventory.js';
import { newTicketCode } from './orders.js';
import { promoteWaitlist } from './waitlist.js';

export const IMPORT_MAX_ROWS = 1000;
const NAME_MAX = 200;
const COLUMNS = ['email', 'name', 'ticket_type'] as const;

/** One non-blank data record and its 1-based data row number (CI4). */
export interface ImportRow {
  row: number;
  fields: string[];
  malformed: boolean;
}
export interface ImportFile {
  index: Record<(typeof COLUMNS)[number], number>;
  width: number;
  rows: ImportRow[];
}
export interface RowError {
  row: number;
  reason: string;
}

const bad = (message: string) => new AppError('validation_error', message);
const isBlank = (r: string[]) => r.length === 1 && r[0] === '';

/**
 * CI1, CI2, CI6: header names are trimmed and case-insensitive, in any order;
 * extra columns are ignored. Each required column must appear exactly once
 * (400). Blank lines are not data rows. More than 1,000 data rows is 413.
 */
export function readImportFile(records: string[][], malformed: Set<number> = new Set()): ImportFile {
  const header = records[0];
  if (!header || isBlank(header)) throw bad('A header row with email, name and ticket_type is required');
  if (malformed.has(0)) throw bad('The header row is not valid CSV');
  const names = header.map((h) => h.trim().toLowerCase());
  const index = {} as ImportFile['index'];
  for (const col of COLUMNS) {
    const at = names.indexOf(col);
    if (at === -1 || names.lastIndexOf(col) !== at) throw bad(`Header must contain ${col} exactly once`);
    index[col] = at;
  }
  const rows = records
    .map((fields, at) => ({ fields, malformed: malformed.has(at) }))
    .slice(1)
    .filter((r) => !isBlank(r.fields))
    .map((r, i) => ({ row: i + 1, ...r }));
  if (rows.length > IMPORT_MAX_ROWS) {
    throw new AppError('payload_too_large', `At most ${IMPORT_MAX_ROWS} data rows are allowed`);
  }
  return { index, width: header.length, rows };
}

type Checked = { email: string; name: string; ticketTypeId: string } | { reason: string };

/** CI4: the first problem found in a row, or the ticket it would issue. Names are kept verbatim (trimmed). */
function checkRow(file: ImportFile, { fields, malformed }: ImportRow, types: Map<string, string[]>): Checked {
  if (malformed) return { reason: 'a quoted field has text after its closing quote' };
  if (fields.length !== file.width) return { reason: `expected ${file.width} columns, found ${fields.length}` };
  if (fields.some((f) => f.includes('\u0000'))) return { reason: 'contains a NUL character' };
  const email = (fields[file.index.email] as string).trim();
  const name = (fields[file.index.name] as string).trim();
  const typeName = (fields[file.index.ticket_type] as string).trim();
  if (email.length > EMAIL_MAX || !EMAIL_PATTERN.test(email)) return { reason: 'email is not a valid email' };
  if (name === '') return { reason: 'name is required' };
  if (charCount(name) > NAME_MAX) return { reason: `name must be at most ${NAME_MAX} characters` };
  const ids = types.get(typeName) ?? [];
  if (ids.length === 0) return { reason: `ticket_type "${typeName.slice(0, 100)}" is not a ticket type of this event` };
  if (ids.length > 1) return { reason: `ticket_type "${typeName.slice(0, 100)}" matches more than one ticket type` };
  return { email, name, ticketTypeId: ids[0] as string };
}

/**
 * CI1, CI3-CI5 in one transaction. Lock order as order creation: event KEY
 * SHARE (cancellation takes it FOR UPDATE), then this event's ticket types FOR
 * UPDATE by id. Freed units go to the waitlist first (W6); then, if the valid
 * rows need more than remaining for any type, 409 sold_out and nothing is
 * written. Each valid row becomes one comp ticket: price 0, no order, no ledger.
 */
export async function importAttendees(
  pool: Pool,
  eventId: string,
  file: ImportFile,
  holdSeconds: number,
): Promise<{ imported: number; errors: RowError[] }> {
  return withTx(pool, async (tx) => {
    const ev = await tx.query<{ status: string }>('SELECT status FROM events WHERE id = $1 FOR KEY SHARE', [eventId]);
    if (ev.rows[0]?.status === 'cancelled') throw new AppError('event_cancelled', 'Event is cancelled');
    const { rows: tts } = await tx.query<{ id: string; name: string }>(
      `SELECT id, name FROM ticket_types WHERE event_id = $1 ORDER BY id COLLATE "C" FOR UPDATE`,
      [eventId],
    );
    const types = new Map<string, string[]>();
    for (const t of tts) types.set(t.name, [...(types.get(t.name) ?? []), t.id]);
    const errors: RowError[] = [];
    const valid: { email: string; name: string; ticketTypeId: string }[] = [];
    for (const r of file.rows) {
      const c = checkRow(file, r, types);
      if ('reason' in c) errors.push({ row: r.row, reason: c.reason });
      else valid.push(c);
    }
    const need = new Map<string, number>();
    for (const v of valid) need.set(v.ticketTypeId, (need.get(v.ticketTypeId) ?? 0) + 1);
    for (const id of need.keys()) await promoteWaitlist(tx, id, holdSeconds);
    const { rows: stock } = await tx.query<{ id: string; free: number }>(
      // D74, D90: the public `remaining` — units still owed to people on the waitlist are not free.
      `SELECT tt.id, (tt.quantity - ${consumedSql('tt.id')}
                      - (SELECT count(*) FROM waitlist_entries w WHERE w.ticket_type_id = tt.id))::int AS free
         FROM ticket_types tt WHERE tt.id = ANY($1::text[])`,
      [[...need.keys()]],
    );
    if (stock.some((s) => (need.get(s.id) ?? 0) > s.free)) throw new AppError('sold_out', 'Not enough tickets left');
    if (valid.length > 0) {
      await tx.query(
        `INSERT INTO tickets (id, event_id, order_id, ticket_type_id, holder_email, holder_email_lower, holder_name, price_cents, code)
         SELECT u.id, $1, NULL, u.tt, u.email, lower(u.email), u.name, 0, u.code
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) WITH ORDINALITY AS u(id, tt, email, name, code, n)
          ORDER BY u.n`,
        [eventId, valid.map(() => newId()), valid.map((v) => v.ticketTypeId), valid.map((v) => v.email),
          valid.map((v) => v.name), valid.map(() => newTicketCode())],
      );
    }
    return { imported: valid.length, errors };
  });
}
