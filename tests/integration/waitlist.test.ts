import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { expireOverdueOrders, promoteWaitlists } from '../../src/workers/expiry.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent, setStatus } from '../helpers/events.js';
import { bearer, seedUser, type TestUser } from '../helpers/fixtures.js';

let app: FastifyInstance;
const call = caller(() => app);
const GOOD = '4242424242424242';

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

let n = 0;
async function order(eventId: string, u: TestUser, ttId: string, quantity: number) {
  return app.inject({
    method: 'POST', url: `/api/events/${eventId}/orders`,
    headers: { ...bearer(u), 'content-type': 'application/json', 'idempotency-key': `w-${++n}` },
    payload: JSON.stringify({ items: [{ ticket_type_id: ttId, quantity }] }),
  });
}

/** One ticket type of `quantity` (default 2), sold out by one pending order from `holder`. */
async function setup(price = 2500, quantity = 2) {
  const s = await seedPublishedEvent(() => app, [{ name: 'GA', price_cents: price, quantity, max_per_order: quantity }]);
  const tt = s.tts[0]!.id;
  const holder = await seedUser();
  const res = await order(s.event.id, holder, tt, quantity);
  if (res.statusCode !== 201) throw new Error(res.body);
  const url = `/api/events/${s.event.id}/ticket-types/${tt}/waitlist`;
  const join = (u: TestUser | undefined) => call('POST', url, u);
  const leave = (u: TestUser | undefined) => call('DELETE', url, u);
  const me = (u: TestUser | undefined) => call('GET', `${url}/me`, u);
  return { ...s, tt, holder, held: res.json().order as { id: string }, url, join, leave, me };
}

const myOrders = async (u: TestUser) =>
  (await call('GET', '/api/me/orders', u)).json().items as { id: string; status: string; total_cents: number; expires_at: string | null; items: { quantity: number }[] }[];
const remaining = async (eventId: string) => (await call('GET', `/api/events/${eventId}`)).json().ticket_types[0].remaining;
const count = async (sql: string, params: unknown[] = []) =>
  (await testPool().query(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0].n as number;
const users = (k: number) => Promise.all(Array.from({ length: k }, () => seedUser()));

describe('W1-W3 join, position, leave', () => {
  it('W1/W2: joining a sold-out type is 201 {position}, positions are 1-based and first come first served', async () => {
    const s = await setup();
    const [a, b] = await users(2);
    const first = await s.join(a);
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json()).toEqual({ position: 1 });
    expect((await s.join(b)).json()).toEqual({ position: 2 });
    expect((await s.me(b)).json()).toEqual({ position: 2 });
  });

  it('W1: not sold out 409 not_sold_out; twice 409 already_on_waitlist; no token 401', async () => {
    const s = await setup(2500, 3);
    await call('POST', `/api/orders/${s.held.id}/cancel`, s.holder);
    const u = await seedUser();
    const res = await s.join(u);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('not_sold_out');
    const t = await setup();
    expect((await t.join(u)).statusCode).toBe(201);
    const twice = await t.join(u);
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('already_on_waitlist');
    expect((await t.join(undefined)).statusCode).toBe(401);
  });

  it('W1: draft, cancelled or unknown event and a ticket type of another event are 404; started event 409 sales_closed', async () => {
    const s = await setup();
    const u = await seedUser();
    const other = await setup();
    expect((await call('POST', `/api/events/${s.event.id}/ticket-types/${other.tt}/waitlist`, u)).statusCode).toBe(404);
    expect((await call('POST', `/api/events/nope/ticket-types/${s.tt}/waitlist`, u)).statusCode).toBe(404);
    expect((await call('POST', `/api/events/${s.event.id}/ticket-types/a%00b/waitlist`, u)).statusCode).toBe(404);
    await testPool().query(`UPDATE events SET starts_at = now() - interval '1 minute' WHERE id = $1`, [s.event.id]);
    const started = await s.join(u);
    expect(started.statusCode).toBe(409);
    expect(started.json().error.code).toBe('sales_closed');
    await setStatus(s.event.id, 'draft');
    expect((await s.join(u)).statusCode).toBe(404);
    await setStatus(other.event.id, 'cancelled');
    expect((await other.join(u)).statusCode).toBe(404);
  });

  it('W2/W3: leaving moves everyone behind up; leave and me are 404 when not on the list', async () => {
    const s = await setup();
    const [a, b, c, d] = await users(4);
    for (const u of [a, b, c]) await s.join(u);
    const left = await s.leave(a);
    expect(left.statusCode).toBe(204);
    expect(left.body).toBe('');
    expect((await s.me(b)).json()).toEqual({ position: 1 });
    expect((await s.me(c)).json()).toEqual({ position: 2 });
    expect((await s.me(a)).statusCode).toBe(404);
    expect((await s.leave(a)).statusCode).toBe(404);
    expect((await s.leave(d)).statusCode).toBe(404);
    expect((await s.me(undefined)).statusCode).toBe(401);
    expect((await s.leave(undefined)).statusCode).toBe(401);
  });

  it('W2: concurrent joins get distinct positions 1..n', async () => {
    const s = await setup();
    const us = await users(8);
    const res = await Promise.all(us.map((u) => s.join(u)));
    expect(res.map((r) => r.statusCode)).toEqual(Array(8).fill(201));
    expect(res.map((r) => r.json().position).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('W4-W6 promotion', () => {
  it('W4: cancelling an order promotes the first person: a pending order for 1 ticket held ORDER_HOLD_SECONDS; they leave the list', async () => {
    const s = await setup();
    const [a, b, c] = await users(3);
    for (const u of [a, b, c]) await s.join(u);
    expect((await call('POST', `/api/orders/${s.held.id}/cancel`, s.holder)).statusCode).toBe(200);
    for (const u of [a, b]) {
      const mine = await myOrders(u);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ status: 'pending', total_cents: 2500 });
      expect(mine[0]!.items).toEqual([{ ticket_type_id: s.tt, quantity: 1, unit_price_cents: 2500 }]);
      const holdMs = new Date(mine[0]!.expires_at!).getTime() - Date.now();
      expect(holdMs).toBeGreaterThan((app.config.orderHoldSeconds - 30) * 1000);
      expect((await s.me(u)).statusCode).toBe(404);
    }
    expect((await s.me(c)).json()).toEqual({ position: 1 });
    expect(await remaining(s.event.id)).toBe(0);
    const paid = await call('POST', `/api/orders/${(await myOrders(a))[0]!.id}/pay`, a, { card_number: GOOD });
    expect(paid.statusCode).toBe(200);
  });

  it('W4: a refund promotes the next person in the same request', async () => {
    const s = await setup();
    await call('POST', `/api/orders/${s.held.id}/pay`, s.holder, { card_number: GOOD });
    const a = await seedUser();
    await s.join(a);
    const ticket = (await testPool().query('SELECT id FROM tickets WHERE order_id = $1 LIMIT 1', [s.held.id])).rows[0].id;
    const res = await app.inject({
      method: 'POST', url: `/api/orgs/${s.orgId}/orders/${s.held.id}/refunds`,
      headers: { ...bearer(s.owner), 'content-type': 'application/json', 'idempotency-key': 'r1' },
      payload: JSON.stringify({ ticket_ids: [ticket] }),
    });
    expect(res.statusCode, res.body).toBe(201);
    expect((await myOrders(a)).map((o) => o.status)).toEqual(['pending']);
    expect(await count('waitlist_entries')).toBe(0);
  });

  it('W4: a free ticket type promotes straight to a paid order with its ticket and no ledger entry', async () => {
    const s = await setup(0);
    const a = await seedUser();
    // A free order is paid at once, so release by refund.
    await s.join(a);
    const ticket = (await testPool().query('SELECT id FROM tickets WHERE order_id = $1 LIMIT 1', [s.held.id])).rows[0].id;
    await app.inject({
      method: 'POST', url: `/api/orgs/${s.orgId}/orders/${s.held.id}/refunds`,
      headers: { ...bearer(s.owner), 'content-type': 'application/json', 'idempotency-key': 'r1' },
      payload: JSON.stringify({ ticket_ids: [ticket] }),
    });
    const mine = await myOrders(a);
    expect(mine.map((o) => o.status)).toEqual(['paid']);
    expect(mine[0]!.expires_at).toBeNull();
    expect((await call('GET', '/api/me/tickets', a)).json().items).toHaveLength(1);
    expect(await count('ledger_entries')).toBe(0);
  });

  it('W4/W5: expiry promotes (sweeper), and a promoted order that expires or is cancelled promotes the next', async () => {
    const s = await setup(2500, 1);
    const [a, b, c] = await users(3);
    for (const u of [a, b, c]) await s.join(u);
    await testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [s.held.id]);
    await expireOverdueOrders(testPool());
    await promoteWaitlists(testPool(), app.config.orderHoldSeconds);
    const aOrder = (await myOrders(a))[0]!;
    expect(aOrder.status).toBe('pending');
    await testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [aOrder.id]);
    await expireOverdueOrders(testPool());
    await promoteWaitlists(testPool(), app.config.orderHoldSeconds);
    const bOrder = (await myOrders(b))[0]!;
    expect(bOrder.status).toBe('pending');
    await call('POST', `/api/orders/${bOrder.id}/cancel`, b);
    expect((await myOrders(c)).map((o) => o.status)).toEqual(['pending']);
    expect(await count('waitlist_entries')).toBe(0);
  });

  it('W6: an expired hold is never sold publicly while people wait: the order request promotes first, then is sold_out', async () => {
    const s = await setup(2500, 1);
    const a = await seedUser();
    await s.join(a);
    await testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [s.held.id]);
    const buyer = await seedUser();
    const res = await order(s.event.id, buyer, s.tt, 1);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('sold_out');
    expect((await myOrders(a)).map((o) => o.status)).toEqual(['pending']);
  });

  it('W6: each released unit promotes one person; leftovers go back on public sale only once the list is empty', async () => {
    const s = await setup(2500, 3);
    const a = await seedUser();
    await s.join(a);
    await call('POST', `/api/orders/${s.held.id}/cancel`, s.holder);
    expect((await myOrders(a))).toHaveLength(1);
    expect(await remaining(s.event.id)).toBe(2);
    expect(await count('orders WHERE user_id = $1', [a.id])).toBe(1);
  });

  it('W6: no promotion once the event has started; the person stays on the list', async () => {
    const s = await setup();
    const a = await seedUser();
    await s.join(a);
    await testPool().query(`UPDATE events SET starts_at = now() - interval '1 minute' WHERE id = $1`, [s.event.id]);
    await call('POST', `/api/orders/${s.held.id}/cancel`, s.holder);
    await promoteWaitlists(testPool(), app.config.orderHoldSeconds);
    expect(await myOrders(a)).toHaveLength(0);
    expect(await count('waitlist_entries')).toBe(1);
  });

  it('W4: concurrent cancels and refunds never promote more people than units released, nor anyone twice', async () => {
    const s = await setup(2500, 1);
    const holders = await users(4);
    await testPool().query('UPDATE ticket_types SET quantity = 5 WHERE id = $1', [s.tt]);
    const held = [];
    for (const h of holders) held.push((await order(s.event.id, h, s.tt, 1)).json().order.id as string);
    const waiters = await users(6);
    for (const u of waiters) expect((await s.join(u)).statusCode).toBe(201);
    const res = await Promise.all([
      call('POST', `/api/orders/${s.held.id}/cancel`, s.holder),
      ...held.map((id, i) => call('POST', `/api/orders/${id}/cancel`, holders[i])),
    ]);
    expect(res.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    const promoted = (await testPool().query(`SELECT user_id FROM orders WHERE user_id = ANY($1::text[])`, [waiters.map((w) => w.id)])).rows;
    expect(promoted).toHaveLength(5);
    expect(new Set(promoted.map((r) => r.user_id)).size).toBe(5);
    expect(promoted.map((r) => r.user_id).sort()).toEqual(waiters.slice(0, 5).map((w) => w.id).sort());
    expect(await count('waitlist_entries')).toBe(1);
    expect(await remaining(s.event.id)).toBe(0);
  });

  it('W4: event cancellation clears the list with no promotions', async () => {
    const s = await setup();
    const a = await seedUser();
    await s.join(a);
    await call('POST', `/api/orgs/${s.orgId}/events/${s.event.id}/cancel`, s.owner);
    expect(await myOrders(a)).toHaveLength(0);
    expect(await count('waitlist_entries')).toBe(0);
    expect(newId()).toBeTruthy();
  });
});

describe('Phase 6 review fixes', () => {
  async function seedWaiters(ttId: string, k: number): Promise<string[]> {
    const { rows } = await testPool().query<{ id: string }>(
      `INSERT INTO users (id, email, email_lower, name, password_hash)
       SELECT 'w' || lpad(g::text, 21, '0') || substr(md5(random()::text), 1, 0), 'w' || g || '-' || $2 || '@x.test',
              'w' || g || '-' || $2 || '@x.test', 'W', 'x'
         FROM generate_series(1, $1::int) g RETURNING id`,
      [k, newId()],
    );
    for (const r of rows) {
      await testPool().query('INSERT INTO waitlist_entries (id, ticket_type_id, user_id) VALUES ($1, $2, $3)', [newId(), ttId, r.id]);
    }
    return rows.map((r) => r.id);
  }

  it('W1: rejoining while a released unit awaits promotion is 409 already_on_waitlist', async () => {
    const s = await setup(2500, 1);
    const a = await seedUser();
    await s.join(a);
    await testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [s.held.id]);
    const again = await s.join(a);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('already_on_waitlist');
  });

  it('W6: remaining never advertises units that people are waiting for', async () => {
    const s = await setup(2500, 1);
    const [a, b] = await users(2);
    await s.join(a);
    await s.join(b);
    await testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [s.held.id]);
    expect(await remaining(s.event.id)).toBe(0);
    const org = (await call('GET', `/api/orgs/${s.orgId}/events/${s.event.id}`, s.owner)).json();
    expect(org.ticket_types[0].remaining).toBe(0);
  });

  it('W4: reads promote without waiting for the sweeper: waitlist/me and /me/orders', async () => {
    const s = await setup(2500, 1);
    const [a, b] = await users(2);
    await s.join(a);
    await s.join(b);
    await testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [s.held.id]);
    expect((await s.me(a)).statusCode).toBe(404);
    expect((await s.me(b)).json()).toEqual({ position: 1 });
    expect((await myOrders(a)).map((o) => o.status)).toEqual(['pending']);
    const aOrder = (await myOrders(a))[0]!;
    await testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [aOrder.id]);
    expect((await myOrders(b)).map((o) => o.status)).toEqual(['pending']);
  });

  it('W4: a bulk release promotes everyone in line order, using the (ticket_type_id, seq) index', async () => {
    const s = await setup(2500, 300);
    const ids = await seedWaiters(s.tt, 310);
    const t0 = Date.now();
    expect((await call('POST', `/api/orders/${s.held.id}/cancel`, s.holder)).statusCode).toBe(200);
    const elapsed = Date.now() - t0;
    const promoted = (await testPool().query(`SELECT user_id FROM orders WHERE user_id = ANY($1::text[]) ORDER BY seq`, [ids])).rows;
    expect(promoted.map((r) => r.user_id)).toEqual(ids.slice(0, 300));
    expect(await count('waitlist_entries')).toBe(10);
    expect(await count(`order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.user_id = ANY($1::text[]) AND oi.quantity = 1`, [ids])).toBe(300);
    expect(elapsed).toBeLessThan(1500);
    const idx = await testPool().query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'waitlist_entries'`);
    expect(idx.rows.map((r) => r.indexdef).join('\n')).toMatch(/\(ticket_type_id, seq\)/);
  });

  it('W4: a bulk release of a free ticket type issues one paid order and one ticket per person', async () => {
    const s = await setup(0, 5);
    const ids = await seedWaiters(s.tt, 3);
    const tickets = (await testPool().query('SELECT id FROM tickets WHERE order_id = $1', [s.held.id])).rows.map((r) => r.id);
    const res = await app.inject({
      method: 'POST', url: `/api/orgs/${s.orgId}/orders/${s.held.id}/refunds`,
      headers: { ...bearer(s.owner), 'content-type': 'application/json', 'idempotency-key': 'bulk' },
      payload: JSON.stringify({ ticket_ids: tickets }),
    });
    expect(res.statusCode).toBe(201);
    expect(await count(`orders WHERE user_id = ANY($1::text[]) AND status = 'paid' AND expires_at IS NULL`, [ids])).toBe(3);
    expect(await count(`tickets t JOIN orders o ON o.id = t.order_id WHERE o.user_id = ANY($1::text[]) AND t.status = 'valid'`, [ids])).toBe(3);
    expect(await remaining(s.event.id)).toBe(2);
  });
});
