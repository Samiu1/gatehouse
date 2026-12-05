import { withTx, type Pool, type Tx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import type { Cursor } from '../http/pagination.js';
import { isId, newId } from '../ids.js';
import { isOwner, loadAccess, subtreeOf, type Access } from './access.js';

export interface TeamRow {
  id: string;
  seq: number;
  org_id: string;
  name: string;
  parent_team_id: string | null;
  created_at: Date;
}

export interface TeamMemberRow {
  user_id: string;
  email: string;
  name: string;
  user_created_at: Date;
  role: 'lead' | 'member';
  created_at: Date;
  seq: number;
}

/** A root team is level 1; nothing may sit deeper than this (AD4). */
export const MAX_TEAM_DEPTH = 5;

const COLS = 't.id, t.seq, t.org_id, t.name, t.parent_team_id, t.created_at';
const notFound = () => new AppError('not_found', 'Not found');
const forbidden = () => new AppError('forbidden', 'Forbidden');

/**
 * AD5: every change to the team tree or its memberships serializes on the org
 * row. The caller's role and led teams are re-read under that lock (D59), so an
 * owner demoted mid-request is treated as staff, like D38 for org members.
 */
async function lockOrg(tx: Tx, a: Access): Promise<Access> {
  await tx.query('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [a.orgId]);
  return loadAccess(tx, a.orgId, a.userId);
}

/** Team of this org, else 404 (other orgs' teams look the same as missing ones). */
export async function getTeam(db: Pool | Tx, orgId: string, teamId: unknown): Promise<TeamRow> {
  if (!isId(teamId)) throw notFound();
  const { rows } = await db.query<TeamRow>(`SELECT ${COLS} FROM teams t WHERE t.id = $1 AND t.org_id = $2`, [
    teamId,
    orgId,
  ]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

/** Level of a team: 1 for a root. */
async function levelOf(tx: Tx, teamId: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `WITH RECURSIVE up(id, parent) AS (
       SELECT id, parent_team_id FROM teams WHERE id = $1
       UNION ALL SELECT t.id, t.parent_team_id FROM teams t JOIN up ON t.id = up.parent)
     SELECT count(*)::int AS n FROM up`,
    [teamId],
  );
  return rows[0]?.n ?? 1;
}

/** Height of a subtree: 1 for a leaf. */
async function heightOf(tx: Tx, teamId: string): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `WITH RECURSIVE down(id, depth) AS (
       SELECT id, 1 FROM teams WHERE id = $1
       UNION ALL SELECT c.id, down.depth + 1 FROM teams c JOIN down ON c.parent_team_id = down.id)
     SELECT max(depth)::int AS n FROM down`,
    [teamId],
  );
  return rows[0]?.n ?? 1;
}

/** Fresh, under the org lock: does this user lead the team or one of its ancestors? */
async function leadsTeam(tx: Tx, orgId: string, userId: string, teamId: string): Promise<boolean> {
  return (await ledRoots(tx, orgId, userId)).some((root) => root.subtree.includes(teamId));
}

/** Each team the user leads directly, with its subtree. */
async function ledRoots(tx: Tx, orgId: string, userId: string) {
  const { rows } = await tx.query<{ team_id: string }>(
    `SELECT tm.team_id FROM team_memberships tm JOIN teams t ON t.id = tm.team_id
      WHERE t.org_id = $1 AND tm.user_id = $2 AND tm.role = 'lead'`,
    [orgId, userId],
  );
  return Promise.all(rows.map(async (r) => ({ id: r.team_id, subtree: await subtreeOf(tx, [r.team_id]) })));
}

/** AD2, AD4: root teams are owner-only; child teams need the owner or a lead of the parent or an ancestor. */
export async function createTeam(pool: Pool, caller: Access, name: string, parentId: string | null): Promise<TeamRow> {
  return withTx(pool, async (tx) => {
    const a = await lockOrg(tx, caller);
    if (parentId !== null) await getTeam(tx, a.orgId, parentId);
    const allowed = isOwner(a) || (parentId !== null && (await leadsTeam(tx, a.orgId, a.userId, parentId)));
    if (!allowed) throw forbidden();
    if (parentId !== null && (await levelOf(tx, parentId)) + 1 > MAX_TEAM_DEPTH) {
      throw new AppError('team_too_deep', `Teams nest at most ${MAX_TEAM_DEPTH} levels`);
    }
    const { rows } = await tx.query<TeamRow>(
      `INSERT INTO teams AS t (id, org_id, name, parent_team_id) VALUES ($1, $2, $3, $4) RETURNING ${COLS}`,
      [newId(), a.orgId, name, parentId],
    );
    return rows[0] as TeamRow;
  });
}

/** AD2, AD4: owner only. team_cycle is checked before team_too_deep; the moved subtree's height counts. */
export async function updateTeam(
  pool: Pool,
  caller: Access,
  teamId: string,
  patch: { name?: string; parent_team_id?: string | null },
): Promise<TeamRow> {
  return withTx(pool, async (tx) => {
    const a = await lockOrg(tx, caller);
    const orgId = a.orgId;
    const team = await getTeam(tx, orgId, teamId);
    if (!isOwner(a)) throw forbidden();
    const parentId = patch.parent_team_id === undefined ? team.parent_team_id : patch.parent_team_id;
    if (patch.parent_team_id !== undefined && parentId !== null) {
      await getTeam(tx, orgId, parentId);
      if ((await subtreeOf(tx, [teamId])).includes(parentId)) {
        throw new AppError('team_cycle', 'A team cannot be moved under itself or its descendants');
      }
      if ((await levelOf(tx, parentId)) + (await heightOf(tx, teamId)) > MAX_TEAM_DEPTH) {
        throw new AppError('team_too_deep', `Teams nest at most ${MAX_TEAM_DEPTH} levels`);
      }
    }
    const { rows } = await tx.query<TeamRow>(
      `UPDATE teams t SET name = $2, parent_team_id = $3 WHERE t.id = $1 RETURNING ${COLS}`,
      [teamId, patch.name ?? team.name, parentId],
    );
    return rows[0] as TeamRow;
  });
}

/** AD4: child teams or events in any status block deletion. Memberships go with the team. */
export async function deleteTeam(pool: Pool, caller: Access, teamId: string): Promise<void> {
  await withTx(pool, async (tx) => {
    const a = await lockOrg(tx, caller);
    await getTeam(tx, a.orgId, teamId);
    if (!isOwner(a)) throw forbidden();
    // D58: waits for event writes that key-share this team, so their events are counted below.
    await tx.query('SELECT 1 FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
    const { rows } = await tx.query<{ busy: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM teams WHERE parent_team_id = $1)
           OR EXISTS (SELECT 1 FROM events WHERE team_id = $1) AS busy`,
      [teamId],
    );
    if (rows[0]?.busy) throw new AppError('team_not_empty', 'Team has child teams or events');
    await tx.query('DELETE FROM teams WHERE id = $1', [teamId]);
  });
}

const KEYSET = (alias: string) =>
  `($2::timestamptz IS NULL OR (${alias}.created_at, ${alias}.seq) > ($2::timestamptz, $3::bigint))
   ORDER BY ${alias}.created_at, ${alias}.seq LIMIT $4`;
const keyset = (after: Cursor | null, limit: number) => [after?.createdAt ?? null, after?.seq ?? 0, limit + 1];

export async function listTeams(pool: Pool, orgId: string, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<TeamRow>(`SELECT ${COLS} FROM teams t WHERE t.org_id = $1 AND ${KEYSET('t')}`, [
    orgId,
    ...keyset(after, limit),
  ]);
  return rows;
}

const MEMBER_COLS = `tm.user_id, u.email, u.name, u.created_at AS user_created_at, tm.role, tm.created_at, tm.seq`;

export async function listTeamMembers(pool: Pool, teamId: string, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<TeamMemberRow>(
    `SELECT ${MEMBER_COLS} FROM team_memberships tm JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = $1 AND ${KEYSET('tm')}`,
    [teamId, ...keyset(after, limit)],
  );
  return rows;
}

export async function isTeamMember(db: Pool | Tx, teamId: string, userId: unknown): Promise<boolean> {
  if (!isId(userId)) return false;
  const { rowCount } = await db.query('SELECT 1 FROM team_memberships WHERE team_id = $1 AND user_id = $2', [
    teamId,
    userId,
  ]);
  return rowCount === 1;
}

async function teamIdsOf(tx: Tx, orgId: string, userId: string): Promise<string[]> {
  const { rows } = await tx.query<{ team_id: string }>(
    `SELECT tm.team_id FROM team_memberships tm JOIN teams t ON t.id = tm.team_id WHERE t.org_id = $1 AND tm.user_id = $2`,
    [orgId, userId],
  );
  return rows.map((r) => r.team_id);
}

/**
 * AD3: owners add anyone in the org. A lead may add to a team in a subtree they
 * lead, and only users already in a team of that same subtree, so a first team
 * is always owner-only.
 */
export async function addTeamMember(
  pool: Pool,
  caller: Access,
  teamId: string,
  userId: string,
  role: 'lead' | 'member',
): Promise<TeamMemberRow> {
  return withTx(pool, async (tx) => {
    const a = await lockOrg(tx, caller);
    await getTeam(tx, a.orgId, teamId);
    const { rowCount } = await tx.query('SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, userId]);
    if (!rowCount) throw notFound();
    if (!isOwner(a)) {
      const targetTeams = await teamIdsOf(tx, a.orgId, userId);
      const roots = await ledRoots(tx, a.orgId, a.userId);
      const ok = roots.some((r) => r.subtree.includes(teamId) && targetTeams.some((t) => r.subtree.includes(t)));
      if (!ok) throw forbidden();
    }
    const inserted = await tx.query(
      `INSERT INTO team_memberships (team_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [teamId, userId, role],
    );
    if (inserted.rowCount === 0) throw new AppError('already_member', 'User is already in this team');
    const { rows } = await tx.query<TeamMemberRow>(
      `SELECT ${MEMBER_COLS} FROM team_memberships tm JOIN users u ON u.id = tm.user_id
        WHERE tm.team_id = $1 AND tm.user_id = $2`,
      [teamId, userId],
    );
    return rows[0] as TeamMemberRow;
  });
}

/** AD3: a lead may remove within their subtree, but never from a user's last team (themselves included). */
export async function removeTeamMember(pool: Pool, caller: Access, teamId: string, userId: string): Promise<void> {
  await withTx(pool, async (tx) => {
    const a = await lockOrg(tx, caller);
    await getTeam(tx, a.orgId, teamId);
    if (!(await isTeamMember(tx, teamId, userId))) throw notFound();
    if (!isOwner(a)) {
      if (!(await leadsTeam(tx, a.orgId, a.userId, teamId))) throw forbidden();
      if ((await teamIdsOf(tx, a.orgId, userId)).length <= 1) throw forbidden();
    }
    await tx.query('DELETE FROM team_memberships WHERE team_id = $1 AND user_id = $2', [teamId, userId]);
  });
}
