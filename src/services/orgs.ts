import { AppError } from '../http/errors.js';
import type { Role } from '../http/guards.js';
import type { Cursor } from '../http/pagination.js';
import { withTx, type Pool, type Tx } from '../db/pool.js';
import { newId } from '../ids.js';

export interface OrgRow {
  id: string;
  name: string;
  slug: string;
  created_at: Date;
}

export interface MemberRow {
  user_id: string;
  email: string;
  name: string;
  user_created_at: Date;
  role: Role;
  created_at: Date;
  seq: number;
}

const ORG_COLS = 'o.id, o.name, o.slug, o.created_at';
const MEMBER_COLS = `m.user_id, u.email, u.name, u.created_at AS user_created_at,
                     m.role, m.created_at, m.seq`;
const notFound = () => new AppError('not_found', 'Not found');
const lastOwner = () => new AppError('last_owner', 'An org must keep at least one owner');

/** M1, M2: unique slug enforced by the DB; creator becomes owner in the same transaction. */
export async function createOrg(pool: Pool, userId: string, name: string, slug: string): Promise<OrgRow> {
  return withTx(pool, async (tx) => {
    const { rows } = await tx.query<OrgRow>(
      `INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)
       ON CONFLICT (slug) DO NOTHING
       RETURNING id, name, slug, created_at`,
      [newId(), name, slug],
    );
    const org = rows[0];
    if (!org) throw new AppError('slug_taken', 'Slug is already taken');
    await tx.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [org.id, userId]);
    return org;
  });
}

/** M3: the caller's orgs, oldest first by org creation (D39). Fetches limit + 1. */
export async function listMyOrgs(pool: Pool, userId: string, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<OrgRow & { role: Role; seq: number }>(
    `SELECT ${ORG_COLS}, o.seq, m.role
       FROM memberships m JOIN orgs o ON o.id = m.org_id
      WHERE m.user_id = $1
        AND ($2::timestamptz IS NULL OR (o.created_at, o.seq) > ($2::timestamptz, $3::bigint))
      ORDER BY o.created_at, o.seq
      LIMIT $4`,
    [userId, after?.createdAt ?? null, after?.seq ?? 0, limit + 1],
  );
  return rows;
}

export async function getOrg(pool: Pool, orgId: string): Promise<OrgRow> {
  const { rows } = await pool.query<OrgRow>(`SELECT ${ORG_COLS} FROM orgs o WHERE o.id = $1`, [orgId]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

/** M5: members in the order they joined. Fetches limit + 1. */
export async function listMembers(pool: Pool, orgId: string, limit: number, after: Cursor | null) {
  const { rows } = await pool.query<MemberRow>(
    `SELECT ${MEMBER_COLS}
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1
        AND ($2::timestamptz IS NULL OR (m.created_at, m.seq) > ($2::timestamptz, $3::bigint))
      ORDER BY m.created_at, m.seq
      LIMIT $4`,
    [orgId, after?.createdAt ?? null, after?.seq ?? 0, limit + 1],
  );
  return rows;
}

/** Target membership with user fields, or null. */
export async function findMember(db: Pool | Tx, orgId: string, userId: string): Promise<MemberRow | null> {
  const { rows } = await db.query<MemberRow>(
    `SELECT ${MEMBER_COLS}
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND m.user_id = $2`,
    [orgId, userId],
  );
  return rows[0] ?? null;
}

/** Lock the org row so every membership change serializes (D38). */
async function lockOrg(tx: Tx, orgId: string): Promise<void> {
  await tx.query('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId]);
}

/** Under the org lock: the caller must still be an owner (D38). */
async function recheckOwner(tx: Tx, orgId: string, callerId: string): Promise<void> {
  const caller = await findMember(tx, orgId, callerId);
  if (!caller) throw notFound();
  if (caller.role !== 'owner') throw new AppError('forbidden', 'Forbidden');
}

/**
 * M6: unknown email 404; existing member 409 (the PK makes concurrent adds safe).
 * Runs under the org lock so a caller demoted mid-flight cannot add an owner (D38).
 * Insert and read are one statement, so a concurrent removal cannot turn this into a 500.
 */
export async function addMember(
  pool: Pool,
  orgId: string,
  callerId: string,
  email: string,
  role: Role,
): Promise<MemberRow> {
  return withTx(pool, async (tx) => {
    await lockOrg(tx, orgId);
    await recheckOwner(tx, orgId, callerId);
    const { rows: users } = await tx.query<{ id: string }>(
      'SELECT id FROM users WHERE email_lower = $1',
      [email.toLowerCase()],
    );
    const user = users[0];
    if (!user) throw notFound();
    const { rows } = await tx.query<MemberRow>(
      `WITH ins AS (
         INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, user_id) DO NOTHING
         RETURNING user_id, role, created_at, seq
       )
       SELECT ins.user_id, u.email, u.name, u.created_at AS user_created_at,
              ins.role, ins.created_at, ins.seq
         FROM ins JOIN users u ON u.id = ins.user_id`,
      [orgId, user.id, role],
    );
    if (!rows[0]) throw new AppError('already_member', 'User is already a member');
    return rows[0];
  });
}

/**
 * M7-M9: lock the org row so owner changes serialize, then re-check under the
 * lock. The last-owner rule is checked before the caller's role is re-checked,
 * so two owners demoting each other at once get 200 and 409 last_owner (D38).
 */
async function underOrgLock<T>(
  pool: Pool,
  orgId: string,
  callerId: string,
  targetId: string,
  removesOwner: (target: MemberRow) => boolean,
  apply: (tx: Tx, target: MemberRow) => Promise<T>,
): Promise<T> {
  return withTx(pool, async (tx) => {
    await lockOrg(tx, orgId);
    const target = await findMember(tx, orgId, targetId);
    if (!target) throw notFound();
    if (target.role === 'owner' && removesOwner(target)) {
      const { rows } = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM memberships WHERE org_id = $1 AND role = 'owner'`,
        [orgId],
      );
      if ((rows[0]?.n ?? 0) <= 1) throw lastOwner();
    }
    await recheckOwner(tx, orgId, callerId);
    return apply(tx, target);
  });
}

export function changeRole(pool: Pool, orgId: string, callerId: string, targetId: string, role: Role) {
  return underOrgLock(pool, orgId, callerId, targetId, () => role !== 'owner', async (tx, target) => {
    if (target.role === role) return target;
    await tx.query('UPDATE memberships SET role = $3 WHERE org_id = $1 AND user_id = $2', [orgId, targetId, role]);
    return { ...target, role };
  });
}

export function removeMember(pool: Pool, orgId: string, callerId: string, targetId: string) {
  return underOrgLock(pool, orgId, callerId, targetId, () => true, async (tx) => {
    await tx.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [orgId, targetId]);
    // AD7: leaving the org removes every team membership in it.
    await tx.query(
      'DELETE FROM team_memberships WHERE user_id = $2 AND team_id IN (SELECT id FROM teams WHERE org_id = $1)',
      [orgId, targetId],
    );
  });
}
