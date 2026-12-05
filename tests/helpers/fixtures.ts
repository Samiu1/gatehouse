import { randomBytes } from 'node:crypto';
import { hashToken } from '../../src/http/auth.js';
import { newId } from '../../src/ids.js';
import { testPool } from './app.js';

export interface TestUser {
  id: string;
  email: string;
  token: string;
}

/** Insert a user plus a live session directly. Password hash is a placeholder. */
export async function seedUser(
  email = `u-${newId()}@example.test`,
  session: { expiresInSec?: number; revoked?: boolean } = {},
): Promise<TestUser> {
  const id = newId();
  await testPool().query(
    `INSERT INTO users (id, email, email_lower, name, password_hash) VALUES ($1, $2, $3, $4, 'x')`,
    [id, email, email.toLowerCase(), 'Test User'],
  );
  const token = randomBytes(32).toString('base64url');
  await testPool().query(
    `INSERT INTO sessions (token_hash, user_id, expires_at, revoked_at)
     VALUES ($1, $2, now() + make_interval(secs => $3), CASE WHEN $4 THEN now() END)`,
    [hashToken(token), id, session.expiresInSec ?? 86_400, session.revoked ?? false],
  );
  return { id, email, token };
}

export async function seedOrg(members: { user: TestUser; role: 'owner' | 'staff' }[]): Promise<string> {
  const id = newId();
  await testPool().query(`INSERT INTO orgs (id, name, slug) VALUES ($1, 'Org', $2)`, [
    id,
    `org-${id.toLowerCase().replace(/[^a-z0-9]/g, '')}`.slice(0, 40),
  ]);
  for (const m of members) {
    await testPool().query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
      id,
      m.user.id,
      m.role,
    ]);
  }
  return id;
}

export const bearer = (u: TestUser) => ({ authorization: `Bearer ${u.token}` });
