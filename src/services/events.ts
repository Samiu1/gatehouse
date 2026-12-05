import { withTx, type Pool, type Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import type { Cursor } from '../http/pagination.js';
import type { EventShape } from '../http/serializers.js';
import { isId, newId } from '../ids.js';
import { localToUtc } from '../time.js';
import { eventVisibleSql, visibleTeamsParam, type Access } from './access.js';

export type EventRow = EventShape & { seq: number };

/** The fields a client can set; each is already type and length checked. */
export interface EventFields {
  title: string;
  description: string;
  timezone: string;
  starts_at_local: unknown;
  ends_at_local: unknown;
}

const COLS = `e.id, e.seq, e.org_id, e.team_id, e.title, e.description, e.timezone, e.starts_at_local,
  e.ends_at_local, e.starts_at, e.ends_at, e.status, e.has_cover, e.created_at`;
const notFound = () => new AppError('not_found', 'Not found');
const KEYSET = `($2::timestamptz IS NULL OR (e.created_at, e.seq) > ($2::timestamptz, $3::bigint))
  ORDER BY e.created_at, e.seq LIMIT $4`;
const keyset = (after: Cursor | null, limit: number) => [after?.createdAt ?? null, after?.seq ?? 0, limit + 1];

/** E4-E6: derive UTC instants and require the end after the start. */
function toInstants(f: EventFields): { startsAt: Date; endsAt: Date } {
  const startsAt = localToUtc(f.starts_at_local, f.timezone, 'starts_at_local');
  const endsAt = localToUtc(f.ends_at_local, f.timezone, 'ends_at_local');
  if (endsAt <= startsAt) throw new AppError('validation_error', 'ends_at must be after starts_at');
  return { startsAt, endsAt };
}

export function assertNotCancelled(status: string): void {
  if (status === 'cancelled') throw new AppError('event_cancelled', 'Event is cancelled');
}

/**
 * AD5, AD6 (D58): key-share the target team row, so a team delete (team FOR
 * UPDATE) waits for us or we see it gone (404, as for other orgs' teams).
 * Callers take this lock after any event lock: nothing holding a team lock
 * ever waits on an event, so the order and team paths cannot deadlock.
 */
async function lockTeam(tx: Tx, orgId: string, teamId: string | null): Promise<void> {
  if (teamId === null) return;
  const found = isId(teamId)
    ? await tx.query('SELECT 1 FROM teams WHERE id = $1 AND org_id = $2 FOR KEY SHARE', [teamId, orgId])
    : { rowCount: 0 };
  if (!found.rowCount) throw new AppError('not_found', 'Not found');
}

export async function createEvent(
  pool: Pool,
  orgId: string,
  f: EventFields,
  team: { id: string | null; authorize: () => void },
): Promise<EventRow> {
  const { startsAt, endsAt } = toInstants(f);
  return withTx(pool, async (tx) => {
    // The insert key-shares the org row through its foreign key anyway; taking it first keeps org before team.
    await tx.query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
    await lockTeam(tx, orgId, team.id);
    team.authorize();
    const { rows } = await tx.query<EventRow>(
      `INSERT INTO events AS e (id, org_id, team_id, title, description, timezone, starts_at_local, ends_at_local,
                                starts_at, ends_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${COLS}`,
      [newId(), orgId, team.id, f.title, f.description, f.timezone, f.starts_at_local, f.ends_at_local,
        startsAt, endsAt],
    );
    return rows[0] as EventRow;
  });
}

export async function getEvent(db: Pool | Tx, eventId: string, lock: '' | 'FOR UPDATE' | 'FOR SHARE' = '') {
  const { rows } = await db.query<EventRow>(`SELECT ${COLS} FROM events e WHERE e.id = $1 ${lock}`, [eventId]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

/** E7, AD10: every status, only events the caller can see. Fetches limit + 1. */
export async function listOrgEvents(pool: Pool, a: Access, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<EventRow>(
    `SELECT ${COLS} FROM events e WHERE e.org_id = $1 AND ${eventVisibleSql('e', '$5')} AND ${KEYSET}`,
    [a.orgId, ...keyset(after, limit), visibleTeamsParam(a)],
  );
  return rows;
}

/** E11: published only, optionally one org by slug. Fetches limit + 1. */
export async function listPublishedEvents(pool: Pool, slug: string | null, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<EventRow>(
    `SELECT ${COLS} FROM events e
      WHERE e.status = 'published'
        AND ($1::text IS NULL OR e.org_id = (SELECT id FROM orgs WHERE slug = $1))
        AND ${KEYSET}`,
    [slug, ...keyset(after, limit)],
  );
  return rows;
}

/**
 * E8, E10: merge under the row lock so concurrent patches cannot mix stale
 * times. Merged values are validated (400) before the cancelled check (409).
 */
export async function updateEvent(
  pool: Pool,
  orgId: string,
  eventId: string,
  patch: Partial<EventFields>,
  move?: { to: string | null; authorize: (from: string | null, to: string | null) => void },
): Promise<EventRow> {
  return withTx(pool, async (tx) => {
    const current = await getEvent(tx, eventId, 'FOR UPDATE');
    await lockTeam(tx, orgId, move?.to ?? null);
    const teamId = move ? move.to : current.team_id;
    if (move) move.authorize(current.team_id, move.to);
    const next: EventFields = { ...current, ...patch };
    const { startsAt, endsAt } = toInstants(next);
    assertNotCancelled(current.status);
    const { rows } = await tx.query<EventRow>(
      `UPDATE events e SET title = $2, description = $3, timezone = $4, starts_at_local = $5,
              ends_at_local = $6, starts_at = $7, ends_at = $8, team_id = $9
        WHERE e.id = $1 RETURNING ${COLS}`,
      [eventId, next.title, next.description, next.timezone, next.starts_at_local, next.ends_at_local,
        startsAt, endsAt, teamId],
    );
    return rows[0] as EventRow;
  });
}

/** E9: idempotent for published events; needs at least one ticket type. */
export async function publishEvent(pool: Pool, eventId: string): Promise<EventRow> {
  return withTx(pool, async (tx) => {
    const event = await getEvent(tx, eventId, 'FOR UPDATE');
    assertNotCancelled(event.status);
    if (event.status === 'published') return event;
    const { rowCount } = await tx.query('SELECT 1 FROM ticket_types WHERE event_id = $1 LIMIT 1', [eventId]);
    if (!rowCount) throw new AppError('no_ticket_types', 'Add a ticket type before publishing');
    await tx.query(`UPDATE events SET status = 'published' WHERE id = $1`, [eventId]);
    return { ...event, status: 'published' };
  });
}
