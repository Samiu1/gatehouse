import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from '../db/pool.js';
import { AppError } from './errors.js';

export interface AuthUser {
  id: string;
  email: string;
  email_lower: string;
  name: string;
  created_at: Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Resolved in onRequest; null when no valid bearer was sent. */
    user: AuthUser | null;
    /** SHA-256 of the presented token, for logout. */
    sessionTokenHash: string | null;
  }
}

/** Tokens are randomBytes(32) base64url: exactly 43 chars (D10). */
const BEARER_PATTERN = /^Bearer ([A-Za-z0-9_-]{43})$/i;

/** Sessions store only this hash, so a DB leak exposes no usable tokens. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

async function lookupSession(
  pool: Pool,
  header: unknown,
): Promise<{ user: AuthUser; tokenHash: string } | null> {
  if (typeof header !== 'string') return null;
  const match = BEARER_PATTERN.exec(header);
  if (!match) return null;
  const tokenHash = hashToken(match[1] as string);
  const { rows } = await pool.query<AuthUser>(
    `SELECT u.id, u.email, u.email_lower, u.name, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [tokenHash],
  );
  return rows[0] ? { user: rows[0], tokenHash } : null;
}

/** Step 1 of the error pipeline. Public routes simply ignore req.user. */
export function installAuth(app: FastifyInstance): void {
  app.decorateRequest('user', null);
  app.decorateRequest('sessionTokenHash', null);
  app.addHook('onRequest', async (req) => {
    const session = await lookupSession(app.pool, req.headers.authorization);
    req.user = session?.user ?? null;
    req.sessionTokenHash = session?.tokenHash ?? null;
  });
}

/** 401 unauthenticated unless a valid, unexpired, unrevoked session was presented. */
export function requireUser(req: FastifyRequest): AuthUser {
  if (!req.user) throw new AppError('unauthenticated', 'Authentication required');
  return req.user;
}
