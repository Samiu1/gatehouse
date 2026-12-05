import type { Pool, Tx } from '../db/pool.js';
import { isId } from '../ids.js';
import { AppError } from './errors.js';

export type Role = 'owner' | 'staff';

export interface Membership {
  orgId: string;
  userId: string;
  role: Role;
}

const notFound = () => new AppError('not_found', 'Not found');

/**
 * Step 2 of the error pipeline. Unknown org, malformed id and non-member all
 * look the same: 404, so other tenants' orgs are never revealed (C11).
 */
export async function loadMembership(db: Pool | Tx, orgId: unknown, userId: string): Promise<Membership> {
  if (!isId(orgId)) throw notFound();
  const { rows } = await db.query<{ role: Role }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
    [orgId, userId],
  );
  const row = rows[0];
  if (!row) throw notFound();
  return { orgId, userId, role: row.role };
}

/** Step 2, parent chain: the event must belong to the org the caller was checked against. */
export async function assertEventInOrg(db: Pool | Tx, orgId: string, eventId: unknown): Promise<string> {
  if (!isId(eventId)) throw notFound();
  const { rowCount } = await db.query('SELECT 1 FROM events WHERE id = $1 AND org_id = $2', [eventId, orgId]);
  if (!rowCount) throw notFound();
  return eventId;
}

/** Step 2, parent chain: the ticket type must belong to that event. */
export async function assertTicketTypeInEvent(db: Pool | Tx, eventId: string, ttId: unknown): Promise<string> {
  if (!isId(ttId)) throw notFound();
  const { rowCount } = await db.query('SELECT 1 FROM ticket_types WHERE id = $1 AND event_id = $2', [
    ttId,
    eventId,
  ]);
  if (!rowCount) throw notFound();
  return ttId;
}

/** Step 3 of the error pipeline: a member without the role gets 403. */
export function requireRole(m: Membership, roles: readonly Role[]): void {
  if (!roles.includes(m.role)) throw new AppError('forbidden', 'Forbidden');
}
