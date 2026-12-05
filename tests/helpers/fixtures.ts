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

/** Simulate sold tickets (valid, checked_in or void) without the order flow. */
export async function seedTickets(
  eventId: string,
  ticketTypeId: string,
  count: number,
  status: 'valid' | 'checked_in' | 'void' = 'valid',
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await testPool().query(
      `INSERT INTO tickets (id, event_id, ticket_type_id, holder_email, holder_email_lower, holder_name,
                            price_cents, code, status)
       VALUES ($1, $2, $3, 'h@example.test', 'h@example.test', 'Holder', 0, $4, $5)`,
      [newId(), eventId, ticketTypeId, newId(), status],
    );
  }
}

/** Simulate an order holding inventory. A negative expiresInSec means the hold is overdue. */
export async function seedHold(
  opts: { orgId: string; eventId: string; ticketTypeId: string; userId: string; quantity: number },
  expiresInSec = 600,
  status = 'pending',
): Promise<void> {
  const orderId = newId();
  await testPool().query(
    `INSERT INTO orders (id, org_id, event_id, user_id, total_cents, status, expires_at)
     VALUES ($1, $2, $3, $4, 0, $5, now() + make_interval(secs => $6))`,
    [orderId, opts.orgId, opts.eventId, opts.userId, status, expiresInSec],
  );
  await testPool().query(
    `INSERT INTO order_items (id, order_id, ticket_type_id, quantity, unit_price_cents)
     VALUES ($1, $2, $3, $4, 0)`,
    [newId(), orderId, opts.ticketTypeId, opts.quantity],
  );
}
