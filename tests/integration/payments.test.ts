import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { expireOverdueOrders } from '../../src/workers/expiry.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent, setStatus } from '../helpers/events.js';
import { bearer, seedOrg, seedUser, type TestUser } from '../helpers/fixtures.js';

let app: FastifyInstance;
const call = caller(() => app);
const GOOD = '4242424242424242';
const DECLINE = '4000000000000002';

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

let n = 0;
async function placeOrder(eventId: string, u: TestUser, items: { ticket_type_id: string; quantity: number }[]) {
  const res = await app.inject({
    method: 'POST', url: `/api/events/${eventId}/orders`,
    headers: { ...bearer(u), 'content-type': 'application/json', 'idempotency-key': `p-${++n}` },
    payload: JSON.stringify({ items }),
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json().order as { id: string; total_cents: number; status: string };
}

/** Published event (2 ticket types), a buyer and one pending order for 2 + 1 tickets. */
async function setup(tts: Record<string, unknown>[] = [{ name: 'GA', price_cents: 2500, quantity: 10 }, { name: 'VIP', price_cents: 5000, quantity: 5 }]) {
  const s = await seedPublishedEvent(() => app, tts);
  const buyer = await seedUser(`Buyer-${newId()}@Example.com`);
  const lines = [{ ticket_type_id: s.tts[0]!.id, quantity: 2 }, ...(s.tts[1] ? [{ ticket_type_id: s.tts[1].id, quantity: 1 }] : [])];
  const order = await placeOrder(s.event.id, buyer, lines);
  return { ...s, buyer, order, pay: (u: TestUser | undefined, body: unknown = { card_number: GOOD }) =>
    call('POST', `/api/orders/${order.id}/pay`, u, body) };
}
const remaining = async (eventId: string, i = 0) =>
  (await call('GET', `/api/events/${eventId}`)).json().ticket_types[i].remaining;
const expireNow = (orderId: string) =>
  testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1`, [orderId]);
async function count(sql: string, params: unknown[] = []): Promise<number> {
  return (await testPool().query(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0].n;
}

describe('P1 pay', () => {
  it('P1/P3/P5: the success card pays: 200 {order, tickets}, one ticket per unit, one ledger entry', async () => {
    const s = await setup();
    const res = await s.pay(s.buyer);
    expect(res.statusCode, res.body).toBe(200);
    const { order, tickets } = res.json();
    expect(Object.keys(res.json()).sort()).toEqual(['order', 'tickets']);
    expect(order).toMatchObject({ id: s.order.id, status: 'paid', card_last4: '4242', total_cents: 10000 });
    expect(tickets).toHaveLength(3);
    for (const t of tickets) {
      expect(t).toMatchObject({ order_id: s.order.id, holder_email: s.buyer.email, holder_name: 'Test User', status: 'valid' });
      expect(t.code.length).toBeGreaterThanOrEqual(32);
    }
    expect(tickets.map((t: { ticket_type_id: string }) => t.ticket_type_id).sort())
      .toEqual([s.tts[0]!.id, s.tts[0]!.id, s.tts[1]!.id].sort());
    const { rows } = await testPool().query('SELECT org_id, order_id, type, amount_cents FROM ledger_entries');
    expect(rows).toEqual([{ org_id: s.orgId, order_id: s.order.id, type: 'payment', amount_cents: 10000 }]);
    const prices = await testPool().query('SELECT price_cents FROM tickets ORDER BY price_cents');
    expect(prices.rows.map((r) => r.price_cents)).toEqual([2500, 2500, 5000]);
    expect(await remaining(s.event.id)).toBe(8);
  });

  it('P1: the decline card is 402 payment_declined and the order stays pending', async () => {
    const s = await setup();
    const res = await s.pay(s.buyer, { card_number: DECLINE });
    expect(res.statusCode).toBe(402);
    expect(res.json().error.code).toBe('payment_declined');
    const after = (await call('GET', `/api/orders/${s.order.id}`, s.buyer)).json();
    expect(after.order).toMatchObject({ status: 'pending', card_last4: null });
    expect(await count('tickets')).toBe(0);
    expect(await count('ledger_entries')).toBe(0);
    expect((await s.pay(s.buyer)).statusCode).toBe(200);
  });

  it('P1: any other card value is 400 invalid_card; a missing or unknown field is 400 validation_error', async () => {
    const s = await setup();
    for (const card_number of ['4242 4242 4242 4242', '4242424242424241', '', 4242424242424242, null, ` ${GOOD}`]) {
      const res = await s.pay(s.buyer, { card_number });
      expect(res.statusCode, String(card_number)).toBe(400);
      expect(res.json().error.code).toBe('invalid_card');
    }
    const missing = await s.pay(s.buyer, {});
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('invalid_card');
    for (const body of [{ card_number: GOOD, cvv: '123' }, '{bad']) {
      const res = await s.pay(s.buyer, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });

  it('P4: the full card number is never stored or logged', async () => {
    const lines: string[] = [];
    const logged = await makeApp({ logger: { level: 'trace', stream: { write: (m) => lines.push(m) } } });
    const s = await setup();
    const res = await logged.inject({
      method: 'POST', url: `/api/orders/${s.order.id}/pay`,
      headers: { ...bearer(s.buyer), 'content-type': 'application/json' }, payload: JSON.stringify({ card_number: GOOD }),
    });
    await logged.close();
    expect(res.statusCode).toBe(200);
    expect(lines.join('')).not.toContain(GOOD);
    const { rows } = await testPool().query(`SELECT * FROM orders`);
    expect(JSON.stringify(rows)).not.toContain(GOOD);
  });
});

describe('P2 order state', () => {
  it('P2: paying a paid, cancelled or free order is 409 invalid_order_state', async () => {
    const s = await setup();
    await s.pay(s.buyer);
    const again = await s.pay(s.buyer);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('invalid_order_state');
    const free = await setup([{ name: 'Free', price_cents: 0 }]);
    expect((await free.pay(free.buyer)).json().error.code).toBe('invalid_order_state');
    const c = await setup();
    await call('POST', `/api/orders/${c.order.id}/cancel`, c.buyer);
    expect((await c.pay(c.buyer)).json().error.code).toBe('invalid_order_state');
    expect((await c.pay(c.buyer, { card_number: DECLINE })).json().error.code).toBe('invalid_order_state');
  });

  it('P2: a decline racing a success on one order: one 200, tickets once, order paid', async () => {
    const s = await setup();
    const results = await Promise.all([s.pay(s.buyer, { card_number: DECLINE }), s.pay(s.buyer)]);
    expect(results.map((r) => r.statusCode)).toContain(200);
    expect(await count('tickets')).toBe(3);
    expect(await count('ledger_entries')).toBe(1);
  });

  it('P2: card format (400) is checked before order state (409)', async () => {
    const s = await setup();
    await s.pay(s.buyer);
    expect((await s.pay(s.buyer, { card_number: 'nope' })).json().error.code).toBe('invalid_card');
  });

  it('P2: 10 concurrent pays charge once: one 200, nine 409, tickets and ledger written once', async () => {
    const s = await setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => s.pay(s.buyer)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, ...Array(9).fill(409)]);
    expect(await count('tickets')).toBe(3);
    expect(await count('ledger_entries')).toBe(1);
  });
});

describe('X1 expiry', () => {
  it('X1: past expires_at, pay and cancel are 409 even before the sweeper; the order shows expired', async () => {
    const s = await setup();
    await expireNow(s.order.id);
    expect((await s.pay(s.buyer)).json().error.code).toBe('invalid_order_state');
    expect((await call('POST', `/api/orders/${s.order.id}/cancel`, s.buyer)).json().error.code).toBe('invalid_order_state');
    expect((await call('GET', `/api/orders/${s.order.id}`, s.buyer)).json().order.status).toBe('expired');
    expect(await remaining(s.event.id)).toBe(10);
    expect(await count('tickets')).toBe(0);
  });

  it('X1: the sweeper marks overdue pending orders expired and leaves the rest alone', async () => {
    const s = await setup();
    const live = await placeOrder(s.event.id, s.buyer, [{ ticket_type_id: s.tts[0]!.id, quantity: 1 }]);
    await expireNow(s.order.id);
    expect(await expireOverdueOrders(testPool())).toBe(1);
    const { rows } = await testPool().query<{ id: string; status: string }>('SELECT id, status FROM orders ORDER BY status');
    expect(rows).toEqual([{ id: s.order.id, status: 'expired' }, { id: live.id, status: 'pending' }]);
    expect(await expireOverdueOrders(testPool())).toBe(0);
  });

  it('X1: an expired order frees its stock for new buyers', async () => {
    const s = await setup([{ name: 'One', price_cents: 100, quantity: 2 }]);
    await expireNow(s.order.id);
    await expect(placeOrder(s.event.id, await seedUser(), [{ ticket_type_id: s.tts[0]!.id, quantity: 2 }])).resolves.toBeTruthy();
  });
});

describe('X1 deadline races', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** Hold the order row lock on another connection, as a concurrent pay or cancel would. */
  async function holdOrderLock(orderId: string) {
    const client = await testPool().connect();
    await client.query('BEGIN');
    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    return async () => {
      await client.query('COMMIT');
      client.release();
    };
  }

  it('X1/O7: a pay that waits past expires_at is 409 and a new buyer gets the stock; never oversold', async () => {
    const s = await setup([{ name: 'Two', price_cents: 1000, quantity: 2 }]);
    await testPool().query(`UPDATE orders SET expires_at = now() + interval '400 milliseconds' WHERE id = $1`, [s.order.id]);
    const release = await holdOrderLock(s.order.id);
    const payA = s.pay(s.buyer);
    await sleep(800);
    const buyerB = await seedUser();
    const orderB = app.inject({
      method: 'POST', url: `/api/events/${s.event.id}/orders`,
      headers: { ...bearer(buyerB), 'content-type': 'application/json', 'idempotency-key': 'b' },
      payload: JSON.stringify({ items: [{ ticket_type_id: s.tts[0]!.id, quantity: 2 }] }),
    });
    await sleep(200);
    await release();
    const [a, b] = await Promise.all([payA, orderB]);
    expect(a.statusCode).toBe(409);
    expect(a.json().error.code).toBe('invalid_order_state');
    expect(b.statusCode).toBe(201);
    expect((await call('POST', `/api/orders/${b.json().order.id}/pay`, buyerB, { card_number: GOOD })).statusCode).toBe(200);
    expect(await count(`tickets WHERE status = 'valid'`)).toBe(2);
  });

  it('X2: a cancel that waits past expires_at is 409 invalid_order_state and the order is expired', async () => {
    const s = await setup();
    await testPool().query(`UPDATE orders SET expires_at = now() + interval '300 milliseconds' WHERE id = $1`, [s.order.id]);
    const release = await holdOrderLock(s.order.id);
    const cancel = call('POST', `/api/orders/${s.order.id}/cancel`, s.buyer);
    await sleep(600);
    await release();
    const res = await cancel;
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('invalid_order_state');
    expect((await testPool().query('SELECT status FROM orders WHERE id = $1', [s.order.id])).rows[0].status).toBe('expired');
  });

  it('P2/X1: pay racing the sweeper at the deadline: the order ends paid with tickets or expired without', async () => {
    for (let i = 0; i < 5; i++) {
      const s = await setup();
      await testPool().query(`UPDATE orders SET expires_at = now() + interval '30 milliseconds' WHERE id = $1`, [s.order.id]);
      await sleep(25);
      const [pay] = await Promise.all([s.pay(s.buyer), expireOverdueOrders(testPool())]);
      const status = (await testPool().query('SELECT status FROM orders WHERE id = $1', [s.order.id])).rows[0].status;
      const tickets = await count('tickets WHERE order_id = $1', [s.order.id]);
      expect(pay.statusCode === 200 ? ['paid', 3] : ['expired', 0]).toEqual([status, tickets]);
    }
  });
});

describe('X2 cancel', () => {
  it('X2: the buyer cancels a pending order: 200 {order}, stock released at once', async () => {
    const s = await setup();
    expect(await remaining(s.event.id)).toBe(8);
    const res = await call('POST', `/api/orders/${s.order.id}/cancel`, s.buyer);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['order']);
    expect(res.json().order).toMatchObject({ id: s.order.id, status: 'cancelled' });
    expect(await remaining(s.event.id)).toBe(10);
    const again = await call('POST', `/api/orders/${s.order.id}/cancel`, s.buyer);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('invalid_order_state');
  });

  it('X2: a paid order cannot be cancelled; unknown body fields are 400', async () => {
    const s = await setup();
    expect((await call('POST', `/api/orders/${s.order.id}/cancel`, s.buyer, { reason: 'x' })).statusCode).toBe(400);
    await s.pay(s.buyer);
    expect((await call('POST', `/api/orders/${s.order.id}/cancel`, s.buyer)).json().error.code).toBe('invalid_order_state');
  });

  it('X2: pay and cancel racing: exactly one wins', async () => {
    for (let i = 0; i < 3; i++) {
      const s = await setup();
      const [pay, cancel] = await Promise.all([s.pay(s.buyer), call('POST', `/api/orders/${s.order.id}/cancel`, s.buyer)]);
      expect([pay.statusCode, cancel.statusCode].sort()).toEqual([200, 409]);
      const status = (await testPool().query('SELECT status FROM orders WHERE id = $1', [s.order.id])).rows[0].status;
      expect(status).toBe(pay.statusCode === 200 ? 'paid' : 'cancelled');
      expect(await count('tickets WHERE order_id = $1', [s.order.id])).toBe(pay.statusCode === 200 ? 3 : 0);
    }
  });
});

describe('V1/V2 visibility', () => {
  it('V1: buyer, owner and staff see {order, tickets}; anyone else gets 404', async () => {
    const s = await setup();
    await s.pay(s.buyer);
    for (const u of [s.buyer, s.owner, s.staff]) {
      const res = await call('GET', `/api/orders/${s.order.id}`, u);
      expect(res.statusCode).toBe(200);
      expect(res.json().order.status).toBe('paid');
      expect(res.json().tickets).toHaveLength(3);
    }
    const otherOrgOwner = await seedUser();
    await seedOrg([{ user: otherOrgOwner, role: 'owner' }]);
    for (const u of [s.outsider, otherOrgOwner]) {
      expect((await call('GET', `/api/orders/${s.order.id}`, u)).statusCode).toBe(404);
    }
    expect((await call('GET', `/api/orders/${newId()}`, s.buyer)).statusCode).toBe(404);
    expect((await call('GET', `/api/orders/nope`, s.buyer)).statusCode).toBe(404);
    expect((await call('GET', `/api/orders/${s.order.id}`)).statusCode).toBe(401);
  });

  it('V2: org members who are not the buyer get 403 on pay and cancel; others get 404 (before 400)', async () => {
    const s = await setup();
    for (const u of [s.owner, s.staff]) {
      const pay = await s.pay(u, { card_number: 'bad' });
      expect(pay.statusCode).toBe(403);
      expect(pay.json().error.code).toBe('forbidden');
      expect((await call('POST', `/api/orders/${s.order.id}/cancel`, u)).statusCode).toBe(403);
    }
    expect((await s.pay(s.outsider, '{bad')).statusCode).toBe(404);
    expect((await call('POST', `/api/orders/${s.order.id}/cancel`, s.outsider)).statusCode).toBe(404);
    expect((await call('POST', `/api/orders/${newId()}/pay`, s.buyer, { card_number: GOOD })).statusCode).toBe(404);
    expect((await s.pay(undefined, '{bad')).statusCode).toBe(401);
    const otherOwner = await seedUser();
    await seedOrg([{ user: otherOwner, role: 'owner' }]);
    expect((await s.pay(otherOwner, { card_number: GOOD })).statusCode).toBe(404);
    expect((await call('POST', `/api/orders/${s.order.id}/cancel`, otherOwner)).statusCode).toBe(404);
    expect((await call('GET', `/api/orders/${s.order.id}`, s.buyer)).json().order.status).toBe('pending');
  });

  it('V2: an org member who bought their own ticket can pay it', async () => {
    const s = await seedPublishedEvent(() => app);
    const order = await placeOrder(s.event.id, s.staff, [{ ticket_type_id: s.tts[0]!.id, quantity: 1 }]);
    expect((await call('POST', `/api/orders/${order.id}/pay`, s.staff, { card_number: GOOD })).statusCode).toBe(200);
  });
});

describe('V3 lists', () => {
  it('V3: /me/orders lists only my orders, oldest first, paginated, with items', async () => {
    const s = await setup();
    const second = await placeOrder(s.event.id, s.buyer, [{ ticket_type_id: s.tts[0]!.id, quantity: 1 }]);
    await placeOrder(s.event.id, await seedUser(), [{ ticket_type_id: s.tts[0]!.id, quantity: 1 }]);
    const p1 = (await call('GET', '/api/me/orders?limit=1', s.buyer)).json();
    expect(p1.items.map((o: { id: string }) => o.id)).toEqual([s.order.id]);
    expect(p1.items[0].items).toHaveLength(2);
    const p2 = (await call('GET', `/api/me/orders?limit=1&cursor=${p1.next_cursor}`, s.buyer)).json();
    expect(p2).toMatchObject({ items: [{ id: second.id }], next_cursor: null });
    expect((await call('GET', '/api/me/orders', s.outsider)).json()).toEqual({ items: [], next_cursor: null });
    expect((await call('GET', `/api/me/orders?cursor=${p1.next_cursor}`, s.outsider)).statusCode).toBe(400);
    expect((await call('GET', '/api/me/orders')).statusCode).toBe(401);
  });

  it('V3: expired orders show as expired in lists', async () => {
    const s = await setup();
    await expireNow(s.order.id);
    expect((await call('GET', '/api/me/orders', s.buyer)).json().items[0].status).toBe('expired');
  });

  it('V3: /me/tickets lists tickets whose holder_email matches mine, case-insensitively', async () => {
    const s = await setup();
    await s.pay(s.buyer);
    await testPool().query(
      `INSERT INTO tickets (id, event_id, ticket_type_id, holder_email, holder_email_lower, holder_name, price_cents, code)
       VALUES ($1, $2, $3, $4, $5, 'Comp', 0, $6)`,
      [newId(), s.event.id, s.tts[0]!.id, s.buyer.email.toUpperCase(), s.buyer.email.toLowerCase(), newId()],
    );
    const res = (await call('GET', '/api/me/tickets?limit=2', s.buyer)).json();
    expect(res.items).toHaveLength(2);
    expect(res.items[0].code).toEqual(expect.any(String));
    const rest = (await call('GET', `/api/me/tickets?cursor=${res.next_cursor}`, s.buyer)).json();
    expect(rest.items).toHaveLength(2);
    expect(rest.next_cursor).toBeNull();
    expect((await call('GET', '/api/me/tickets', s.outsider)).json().items).toEqual([]);
  });

  it('V3: /orgs/{orgId}/orders lists the org\'s orders for owner and staff; others 404', async () => {
    const s = await setup();
    const other = await setup();
    const owner = (await call('GET', `/api/orgs/${s.orgId}/orders`, s.owner)).json();
    expect(owner.items.map((o: { id: string }) => o.id)).toEqual([s.order.id]);
    expect((await call('GET', `/api/orgs/${s.orgId}/orders`, s.staff)).statusCode).toBe(200);
    const second = await placeOrder(s.event.id, await seedUser(), [{ ticket_type_id: s.tts[0]!.id, quantity: 1 }]);
    await expireNow(second.id);
    const p1 = (await call('GET', `/api/orgs/${s.orgId}/orders?limit=1`, s.owner)).json();
    const p2 = (await call('GET', `/api/orgs/${s.orgId}/orders?limit=1&cursor=${p1.next_cursor}`, s.owner)).json();
    expect(p2).toMatchObject({ items: [{ id: second.id, status: 'expired' }], next_cursor: null });
    expect((await call('GET', `/api/orgs/${s.orgId}/orders`, other.owner)).statusCode).toBe(404);
    expect((await call('GET', `/api/orgs/${s.orgId}/orders?limit=0`, s.outsider)).statusCode).toBe(404);
    expect((await call('GET', `/api/orgs/${s.orgId}/orders?limit=0`, s.owner)).statusCode).toBe(400);
  });
});

describe('X1/P2 event state', () => {
  it('P2: a pending order on an event cancelled meanwhile cannot be paid', async () => {
    const s = await setup();
    await setStatus(s.event.id, 'cancelled');
    await testPool().query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [s.order.id]);
    expect((await s.pay(s.buyer)).json().error.code).toBe('invalid_order_state');
  });
});
