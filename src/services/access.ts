import type { Pool, Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { loadMembership, type Membership } from '../http/guards.js';
import { isId } from '../ids.js';

/**
 * Addendum A (AD8): the one place that decides which events an org member can
 * see or lead. Routes never check teams themselves.
 */
export interface Access extends Membership {
  /** Team ids whose events this user covers; null means every event (owner, or staff in no team). */
  covered: string[] | null;
  /** Team ids in the subtree of a team this user leads. */
  led: string[];
}

type Db = Pool | Tx;

/** Descendants (including the start teams) of a set of team ids, via a recursive CTE. */
const SUBTREE_CTE = `
  WITH RECURSIVE sub(id) AS (
    SELECT t.id FROM teams t WHERE t.id = ANY($1::text[])
    UNION
    SELECT c.id FROM teams c JOIN sub ON c.parent_team_id = sub.id
  )`;

export async function subtreeOf(db: Db, teamIds: string[]): Promise<string[]> {
  if (teamIds.length === 0) return [];
  const { rows } = await db.query<{ id: string }>(`${SUBTREE_CTE} SELECT id FROM sub`, [teamIds]);
  return rows.map((r) => r.id);
}

async function teamsOf(db: Db, orgId: string, userId: string, role?: 'lead') {
  const { rows } = await db.query<{ team_id: string }>(
    `SELECT tm.team_id FROM team_memberships tm JOIN teams t ON t.id = tm.team_id
      WHERE t.org_id = $1 AND tm.user_id = $2 AND ($3::text IS NULL OR tm.role = $3)`,
    [orgId, userId, role ?? null],
  );
  return rows.map((r) => r.team_id);
}

/** Teams the user belongs to, plus all their descendants. */
export async function coveredTeamIds(db: Db, orgId: string, userId: string): Promise<string[]> {
  return subtreeOf(db, await teamsOf(db, orgId, userId));
}

/** Teams in the subtree of any team the user leads. */
export async function ledTeamIds(db: Db, orgId: string, userId: string): Promise<string[]> {
  return subtreeOf(db, await teamsOf(db, orgId, userId, 'lead'));
}

export const isOwner = (a: Membership): boolean => a.role === 'owner';

/** Owners see everything. Staff in no team see everything. Staff in teams see covered or no-team events. */
async function buildAccess(db: Db, m: Membership): Promise<Access> {
  const led = await ledTeamIds(db, m.orgId, m.userId);
  if (isOwner(m)) return { ...m, covered: null, led };
  const mine = await teamsOf(db, m.orgId, m.userId);
  return { ...m, covered: mine.length === 0 ? null : await subtreeOf(db, mine), led };
}

/** 401 is the caller's job; non-members get 404 (C11). */
export async function loadAccess(db: Db, orgId: unknown, userId: string): Promise<Access> {
  return buildAccess(db, await loadMembership(db, orgId, userId));
}

/** Like loadAccess, but null for a non-member instead of 404 (order views, where buyers also pass). */
export async function findAccess(db: Db, orgId: string, userId: string): Promise<Access | null> {
  try {
    return await loadAccess(db, orgId, userId);
  } catch (err) {
    if (err instanceof AppError && err.code === 'not_found') return null;
    throw err;
  }
}

export function canSeeEvent(a: Access, eventTeamId: string | null): boolean {
  return a.covered === null || eventTeamId === null || a.covered.includes(eventTeamId);
}

/** Nobody leads an event that has no team. */
export function leadsEvent(a: Access, eventTeamId: string | null): boolean {
  return eventTeamId !== null && a.led.includes(eventTeamId);
}

/**
 * AD10: SQL condition for event lists. `$n` must be bound to visibleTeamsParam(a).
 * The alias and placeholder are chosen in code, never from client input.
 */
export function eventVisibleSql(alias: string, placeholder: string): string {
  return `(${placeholder}::text[] IS NULL OR ${alias}.team_id IS NULL OR ${alias}.team_id = ANY(${placeholder}::text[]))`;
}

export const visibleTeamsParam = (a: Access): string[] | null => a.covered;

/**
 * AD9: an event of this org that the caller can see, else 404 (same as a
 * missing event, so hidden events are never revealed).
 */
export async function loadVisibleEvent(db: Db, a: Access, eventId: unknown): Promise<{ id: string; team_id: string | null }> {
  const notFound = new AppError('not_found', 'Not found');
  if (!isId(eventId)) throw notFound;
  const { rows } = await db.query<{ id: string; team_id: string | null }>(
    'SELECT id, team_id FROM events WHERE id = $1 AND org_id = $2',
    [eventId, a.orgId],
  );
  const event = rows[0];
  if (!event || !canSeeEvent(a, event.team_id)) throw notFound;
  return event;
}

/** AD6 on create: staff in teams may only pick no team or a team they cover. */
export function assertMayAssignTeam(a: Access, teamId: string | null): void {
  if (teamId !== null && !canSeeEvent(a, teamId)) {
    throw new AppError('forbidden', 'You can only assign a team you cover');
  }
}

/** AD6 on update: the owner, or a lead of both the current and the new team; leads cannot clear it. */
export function assertMayMoveEvent(a: Access, from: string | null, to: string | null): void {
  if (from === to || isOwner(a)) return;
  if (to !== null && leadsEvent(a, from) && leadsEvent(a, to)) return;
  throw new AppError('forbidden', 'Only the owner or a lead of both teams can move this event');
}
