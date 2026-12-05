import { randomBytes } from 'node:crypto';
import { withTx, type Pool, type Tx } from '../db/pool.js';
import { hashToken } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { newId } from '../ids.js';
import { hashPassword, verifyPassword } from './passwords.js';

export const SESSION_TTL_HOURS = 24;
export const LOGIN_WINDOW_SECONDS = 60;
/** A5: more than this many failures in the window -> 429. */
export const MAX_LOGIN_FAILURES = 10;
export const LOGIN_FAILED_MESSAGE = 'Invalid email or password';

export interface UserRow {
  id: string;
  email: string;
  name: string;
  created_at: Date;
}

export interface AuthResult {
  user: UserRow;
  token: string;
}

/** D10: 32 random bytes; only the SHA-256 hash is stored. */
async function createSession(db: Pool | Tx, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(hours => $3))`,
    [hashToken(token), userId, SESSION_TTL_HOURS],
  );
  return token;
}

export async function registerUser(
  pool: Pool,
  input: { email: string; password: string; name: string },
): Promise<AuthResult> {
  const passwordHash = await hashPassword(input.password);
  return withTx(pool, async (tx) => {
    const { rows } = await tx.query<UserRow>(
      `INSERT INTO users (id, email, email_lower, name, password_hash)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email_lower) DO NOTHING
       RETURNING id, email, name, created_at`,
      [newId(), input.email, input.email.toLowerCase(), input.name, passwordHash],
    );
    const user = rows[0];
    if (!user) throw new AppError('email_taken', 'Email is already registered');
    return { user, token: await createSession(tx, user.id) };
  });
}

/**
 * Count recent failures and reserve one attempt row under a per-email lock,
 * so concurrent wrong guesses cannot slip past the limit. Returns the row id.
 */
async function reserveLoginAttempt(pool: Pool, emailLower: string): Promise<number> {
  return withTx(pool, async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('login:' || $1))`, [emailLower]);
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM login_attempts
        WHERE email_lower = $1 AND created_at > now() - make_interval(secs => $2)`,
      [emailLower, LOGIN_WINDOW_SECONDS],
    );
    if ((rows[0]?.n ?? 0) > MAX_LOGIN_FAILURES) {
      throw new AppError('rate_limited', 'Too many failed logins. Try again later');
    }
    const inserted = await tx.query<{ id: number }>(
      'INSERT INTO login_attempts (email_lower) VALUES ($1) RETURNING id',
      [emailLower],
    );
    return inserted.rows[0]!.id;
  });
}

/** A4/A5: rate limit first, then verify. Success removes the reserved attempt. */
export async function loginUser(pool: Pool, email: string, password: string): Promise<AuthResult> {
  const emailLower = email.toLowerCase();
  const attemptId = await reserveLoginAttempt(pool, emailLower);
  const { rows } = await pool.query<UserRow & { password_hash: string }>(
    'SELECT id, email, name, created_at, password_hash FROM users WHERE email_lower = $1',
    [emailLower],
  );
  const row = rows[0];
  const ok = await verifyPassword(password, row?.password_hash ?? null);
  if (!ok || !row) throw new AppError('unauthenticated', LOGIN_FAILED_MESSAGE);
  await pool.query('DELETE FROM login_attempts WHERE id = $1', [attemptId]);
  const { password_hash: _omit, ...user } = row;
  return { user, token: await createSession(pool, row.id) };
}

/** A6: revoke only the session that made the request. */
export async function revokeSession(pool: Pool, tokenHash: string): Promise<void> {
  await pool.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [
    tokenHash,
  ]);
}
