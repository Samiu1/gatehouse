import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent } from '../helpers/events.js';
import { bearer, seedUser, type TestUser } from '../helpers/fixtures.js';
import { joinTeam, seedTeam } from '../helpers/teams.js';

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
type Line = { ticket_type_id: string; quantity: number };

async function buy(eventId: string, u: TestUser, items: Line[], pay = true) {
  const res = await app.inject({
    method: 'POST', url: `/api/events/${eventId}/orders`,
    headers: { ...bearer(u), 'content-type': 'application/json', 'idempotency-key': `b-${++n}` },
    payload: JSON.stringify({ items }),
  });
  if (res.statusCode !== 201) throw new Error(res.body);
  const order = res.json().order;
  if (!pay || order.status === 'paid') return { order, tickets: res.json().tickets as { id: string; price_cents?: number }[] };
  const paid = await call('POST', `/api/orders/${order.id}/pay`, u, { card_number: GOOD });
  if (paid.statusCode !== 200) throw new Error(paid.body);
  return paid.json() as { order: { id: string; status: string; total_cents: number }; tickets: { id: string }[] };
}

/** GA 2500 x10, VIP 5000 x5, Free 0 x10; a buyer with a paid order of 2 GA + 1 VIP. */
async function setup() {
  const s = await seedPublishedEvent(() => app, [
    { name: 'GA', price_cents: 2500, quantity: 10 },
    { name: 'VIP', price_cents: 5000, quantity: 5 },
    { name: 'Free', price_cents: 0, quantity: 10 },
  ]);
  const buyer = await seedUser(`Buyer-${newId()}@Example.com`);
  const [ga, vip, free] = s.tts as [{ id: string }, { id: string }, { id: string }];
  const paid = await buy(s.event.id, buyer, [{ ticket_type_id: ga.id, quantity: 2 }, { ticket_type_id: vip.id, quantity: 1 }]);
  const priceOf = async (ticketId: string) =>
    (await testPool().query('SELECT price_cents FROM tickets WHERE id = $1', [ticketId])).rows[0].price_cents as number;
  const refundUrl = (orderId: string, orgId = s.orgId) => `/api/orgs/${orgId}/orders/${orderId}/refunds`;
  const refund = (u: TestUser | undefined, orderId: string, body: unknown, key: string | null = `r-${++n}`) =>
    app.inject({
      method: 'POST', url: refundUrl(orderId),
      headers: { ...(u ? bearer(u) : {}), 'content-type': 'application/json', ...(key === null ? {} : { 'idempotency-key': key }) },
      payload: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { ...s, buyer, ga, vip, free, paid, priceOf, refund, refundUrl };
}

const ledger = (u: TestUser, orgId: string, q = '') => call('GET', `/api/orgs/${orgId}/ledger${q}`, u);
const remaining = async (eventId: string, i = 0) =>
  (await call('GET', `/api/events/${eventId}`)).json().ticket_types[i].remaining;
const count = async (sql: string, params: unknown[] = []) =>
  (await testPool().query(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0].n as number;

describe('R1-R7 refunds', () => {
  it('R1/R3/R4/R7: owner refunds one ticket: 201 {refund, order}, partially_refunded, one refund ledger entry, inventory back', async () => {
    const s = await setup();
    const vipTicket = (await testPool().query('SELECT id FROM tickets WHERE ticket_type_id = $1', [s.vip.id])).rows[0].id;
    expect(await remaining(s.event.id, 1)).toBe(4);
    const res = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [vipTicket] });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['order', 'refund']);
    expect(Object.keys(body.refund).sort()).toEqual(['amount_cents', 'created_at', 'id', 'order_id', 'ticket_ids']);
    expect(body.refund).toMatchObject({ order_id: s.paid.order.id, ticket_ids: [vipTicket], amount_cents: 5000 });
    expect(body.refund.created_at).toMatch(/Z$/);
    expect(body.order).toMatchObject({ id: s.paid.order.id, status: 'partially_refunded', total_cents: 10000 });
    const { rows } = await testPool().query(`SELECT type, amount_cents, order_id FROM ledger_entries WHERE type = 'refund'`);
    expect(rows).toEqual([{ type: 'refund', amount_cents: 5000, order_id: s.paid.order.id }]);
    expect((await testPool().query('SELECT status FROM tickets WHERE id = $1', [vipTicket])).rows[0].status).toBe('void');
    expect(await remaining(s.event.id, 1)).toBe(5);
  });

  it('R4: refunding the rest makes the order refunded; amount is the sum of ticket prices', async () => {
    const s = await setup();
    const ids = s.paid.tickets.map((t) => t.id);
    const first = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [ids[0]] });
    expect(first.statusCode).toBe(201);
    const rest = await s.refund(s.owner, s.paid.order.id, { ticket_ids: ids.slice(1) });
    expect(rest.statusCode).toBe(201);
    const expected = (await s.priceOf(ids[1]!)) + (await s.priceOf(ids[2]!));
    expect(rest.json().refund.amount_cents).toBe(expected);
    expect(rest.json().order.status).toBe('refunded');
    expect((await call('GET', `/api/orders/${s.paid.order.id}`, s.buyer)).json().order.status).toBe('refunded');
  });

  it('R1: staff 403, other org 404, unknown order 404, outsider 404, no token 401', async () => {
    const s = await setup();
    const t = s.paid.tickets[0]!.id;
    expect((await s.refund(s.staff, s.paid.order.id, { ticket_ids: [t] })).statusCode).toBe(403);
    expect((await s.refund(s.outsider, s.paid.order.id, { ticket_ids: [t] })).statusCode).toBe(404);
    expect((await s.refund(undefined, s.paid.order.id, { ticket_ids: [t] })).statusCode).toBe(401);
    expect((await s.refund(s.owner, 'nope', { ticket_ids: [t] })).statusCode).toBe(404);
    const other = await setup();
    const cross = await app.inject({
      method: 'POST', url: s.refundUrl(other.paid.order.id),
      headers: { ...bearer(s.owner), 'content-type': 'application/json', 'idempotency-key': 'x' },
      payload: JSON.stringify({ ticket_ids: [other.paid.tickets[0]!.id] }),
    });
    expect(cross.statusCode).toBe(404);
    expect(await count('refunds')).toBe(0);
  });

  it('R1/R5: precedence: staff with a bad body get 403; 400 for bad bodies and missing key', async () => {
    const s = await setup();
    expect((await s.refund(s.staff, s.paid.order.id, '{bad')).statusCode).toBe(403);
    const t = s.paid.tickets[0]!.id;
    for (const body of [{}, { ticket_ids: [] }, { ticket_ids: 'x' }, { ticket_ids: [5] }, { ticket_ids: [t, t] },
      { ticket_ids: [t], extra: 1 }, '{bad', null]) {
      const res = await s.refund(s.owner, s.paid.order.id, body === null ? 'null' : body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    expect((await s.refund(s.owner, s.paid.order.id, { ticket_ids: [t] }, null)).statusCode).toBe(400);
    expect(await count('refunds')).toBe(0);
  });

  it('R5: a ticket from another order (or unknown) is 400 and nothing is refunded', async () => {
    const s = await setup();
    const otherBuyer = await seedUser();
    const other = await buy(s.event.id, otherBuyer, [{ ticket_type_id: s.ga.id, quantity: 1 }]);
    for (const extra of [other.tickets[0]!.id, 'unknown-ticket', 'a\u0000b']) {
      const res = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [s.paid.tickets[0]!.id, extra] });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    expect(await count(`tickets WHERE status = 'void'`)).toBe(0);
  });

  it('R5: already void is 409 already_refunded; checked in is 409 ticket_checked_in; nothing refunded; 400 beats 409', async () => {
    const s = await setup();
    const [a, b, c] = s.paid.tickets.map((t) => t.id) as [string, string, string];
    expect((await s.refund(s.owner, s.paid.order.id, { ticket_ids: [a] })).statusCode).toBe(201);
    const again = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [a, b] });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('already_refunded');
    await testPool().query(`UPDATE tickets SET status = 'checked_in', checked_in_at = now() WHERE id = $1`, [c]);
    const checked = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [b, c] });
    expect(checked.statusCode).toBe(409);
    expect(checked.json().error.code).toBe('ticket_checked_in');
    expect((await testPool().query('SELECT status FROM tickets WHERE id = $1', [b])).rows[0].status).toBe('valid');
    const otherBuyer = await seedUser();
    const other = await buy(s.event.id, otherBuyer, [{ ticket_type_id: s.ga.id, quantity: 1 }]);
    const mixed = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [a, other.tickets[0]!.id] });
    expect(mixed.statusCode).toBe(400);
    expect(await count('refunds')).toBe(1);
  });

  it('R2: pending, cancelled and refunded orders are 409 invalid_order_state', async () => {
    const s = await setup();
    const pending = await buy(s.event.id, s.buyer, [{ ticket_type_id: s.ga.id, quantity: 1 }], false);
    const res = await s.refund(s.owner, pending.order.id, { ticket_ids: [s.paid.tickets[0]!.id] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('invalid_order_state');
    expect((await s.refund(s.owner, pending.order.id, { ticket_ids: ['unknown-ticket'] })).json().error.code)
      .toBe('invalid_order_state');
    await call('POST', `/api/orders/${pending.order.id}/cancel`, s.buyer);
    const cancelled = await s.refund(s.owner, pending.order.id, { ticket_ids: [s.paid.tickets[0]!.id] });
    expect(cancelled.statusCode).toBe(409);
    expect(cancelled.json().error.code).toBe('invalid_order_state');
    await testPool().query(`INSERT INTO tickets (id, event_id, order_id, ticket_type_id, holder_email, holder_email_lower,
      holder_name, price_cents, code) SELECT $1, event_id, $2, ticket_type_id, 'x@y.z', 'x@y.z', 'x', 0, $1
      FROM tickets LIMIT 1`, [`fake-${newId()}`.slice(0, 22), pending.order.id]);
    const fake = (await testPool().query('SELECT id FROM tickets WHERE order_id = $1', [pending.order.id])).rows[0].id;
    const state = await s.refund(s.owner, pending.order.id, { ticket_ids: [fake] });
    expect(state.statusCode).toBe(409);
    expect(state.json().error.code).toBe('invalid_order_state');
    await s.refund(s.owner, s.paid.order.id, { ticket_ids: s.paid.tickets.map((t) => t.id) });
    const done = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [s.paid.tickets[0]!.id] });
    expect(done.statusCode).toBe(409);
    expect(done.json().error.code).toBe('invalid_order_state');
  });

  it('R3/R7: a free order refund voids tickets, marks refunded, writes no ledger entry', async () => {
    const s = await setup();
    const free = await buy(s.event.id, s.buyer, [{ ticket_type_id: s.free.id, quantity: 2 }]);
    expect(free.order.status).toBe('paid');
    const res = await s.refund(s.owner, free.order.id, { ticket_ids: free.tickets.map((t) => t.id) });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().refund.amount_cents).toBe(0);
    expect(res.json().order.status).toBe('refunded');
    expect(await count(`ledger_entries WHERE type = 'refund'`)).toBe(0);
  });

  it('R6: same key and same ticket set (any order) replays the 201; different body 409 idempotency_conflict', async () => {
    const s = await setup();
    const [a, b] = s.paid.tickets.map((t) => t.id) as [string, string];
    const first = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [a, b] }, 'same');
    const second = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [b, a] }, 'same');
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.body).toBe(first.body);
    expect(await count('refunds')).toBe(1);
    expect(await count(`ledger_entries WHERE type = 'refund'`)).toBe(1);
    const conflict = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [a] }, 'same');
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('idempotency_conflict');
  });

  it('R6: concurrent requests with the same key refund once; different keys for one ticket: one 201, one 409', async () => {
    const s = await setup();
    const [a, b] = s.paid.tickets.map((t) => t.id) as [string, string];
    const same = await Promise.all(Array.from({ length: 5 }, () => s.refund(s.owner, s.paid.order.id, { ticket_ids: [a] }, 'k')));
    expect(same.map((r) => r.statusCode)).toEqual([201, 201, 201, 201, 201]);
    const diff = await Promise.all(Array.from({ length: 5 }, () => s.refund(s.owner, s.paid.order.id, { ticket_ids: [b] })));
    expect(diff.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await count('refunds')).toBe(2);
    expect(await count(`ledger_entries WHERE type = 'refund'`)).toBe(2);
  });
});

describe('L1-L3 ledger', () => {
  it('L1: owner sees entries oldest first with the org-wide summary on every page; staff 403; outsider 404', async () => {
    const s = await setup();
    await s.refund(s.owner, s.paid.order.id, { ticket_ids: [s.paid.tickets[0]!.id] });
    const second = await buy(s.event.id, s.buyer, [{ ticket_type_id: s.vip.id, quantity: 1 }]);
    const page1 = await ledger(s.owner, s.orgId, '?limit=2');
    expect(page1.statusCode, page1.body).toBe(200);
    const body = page1.json();
    expect(Object.keys(body).sort()).toEqual(['items', 'next_cursor', 'summary']);
    expect(body.items.map((e: { type: string }) => e.type)).toEqual(['payment', 'refund']);
    expect(Object.keys(body.items[0]).sort()).toEqual(['amount_cents', 'created_at', 'id', 'order_id', 'org_id', 'type']);
    expect(body.items[0].org_id).toBe(s.orgId);
    const price = await s.priceOf(s.paid.tickets[0]!.id);
    const summary = { gross_cents: 15000, refunded_cents: price, net_cents: 15000 - price };
    expect(body.summary).toEqual(summary);
    const page2 = (await ledger(s.owner, s.orgId, `?limit=2&cursor=${encodeURIComponent(body.next_cursor)}`)).json();
    expect(page2.items.map((e: { order_id: string }) => e.order_id)).toEqual([second.order.id]);
    expect(page2.next_cursor).toBeNull();
    expect(page2.summary).toEqual(summary);
    expect((await ledger(s.staff, s.orgId)).statusCode).toBe(403);
    expect((await ledger(s.outsider, s.orgId)).statusCode).toBe(404);
    const empty = await setup();
    await testPool().query('DELETE FROM idempotency_keys');
    expect((await ledger(empty.owner, empty.orgId)).json().summary.gross_cents).toBe(10000);
  });

  it('L2: the database refuses to update or delete a ledger entry', async () => {
    await setup();
    await expect(testPool().query('UPDATE ledger_entries SET amount_cents = 1')).rejects.toThrow();
    await expect(testPool().query('DELETE FROM ledger_entries')).rejects.toThrow();
  });

  it('L3: after concurrent buying, paying and refunding, gross and refunded match orders and void tickets', async () => {
    const s = await setup();
    const buyers = await Promise.all(Array.from({ length: 8 }, () => seedUser()));
    const bought = await Promise.all(buyers.map((u) => buy(s.event.id, u, [{ ticket_type_id: s.ga.id, quantity: 1 }])));
    await Promise.all([
      ...bought.map((b) => s.refund(s.owner, b.order.id, { ticket_ids: [b.tickets[0]!.id] })),
      ...bought.map((b) => s.refund(s.owner, b.order.id, { ticket_ids: [b.tickets[0]!.id] })),
      buy(s.event.id, s.buyer, [{ ticket_type_id: s.vip.id, quantity: 2 }]),
    ]);
    const summary = (await ledger(s.owner, s.orgId)).json().summary;
    const gross = (await testPool().query(`SELECT COALESCE(sum(total_cents), 0)::int AS v FROM orders
      WHERE status IN ('paid', 'partially_refunded', 'refunded')`)).rows[0].v;
    const refunded = (await testPool().query(`SELECT COALESCE(sum(price_cents), 0)::int AS v FROM tickets WHERE status = 'void'`)).rows[0].v;
    expect(summary).toEqual({ gross_cents: gross, refunded_cents: refunded, net_cents: gross - refunded });
    expect(refunded).toBe(8 * 2500);
  });
});

describe('X3 event cancellation', () => {
  const cancel = (u: TestUser | undefined, orgId: string, eventId: string) =>
    call('POST', `/api/orgs/${orgId}/events/${eventId}/cancel`, u);

  it('X3: voids every ticket (checked-in and comp too), refunds paid orders, cancels pending ones, clears the waitlist', async () => {
    const s = await setup();
    const [a] = s.paid.tickets.map((t) => t.id) as [string];
    await s.refund(s.owner, s.paid.order.id, { ticket_ids: [a] });
    const other = await buy(s.event.id, await seedUser(), [{ ticket_type_id: s.vip.id, quantity: 1 }]);
    await testPool().query(`UPDATE tickets SET status = 'checked_in', checked_in_at = now() WHERE id = $1`, [other.tickets[0]!.id]);
    const free = await buy(s.event.id, await seedUser(), [{ ticket_type_id: s.free.id, quantity: 1 }]);
    const pending = await buy(s.event.id, await seedUser(), [{ ticket_type_id: s.ga.id, quantity: 1 }], false);
    await testPool().query(`INSERT INTO tickets (id, event_id, order_id, ticket_type_id, holder_email, holder_email_lower,
      holder_name, price_cents, code) VALUES ($1, $2, NULL, $3, 'c@x.y', 'c@x.y', 'Comp', 0, $1)`, [newId(), s.event.id, s.ga.id]);
    await testPool().query(`INSERT INTO waitlist_entries (id, ticket_type_id, user_id) VALUES ($1, $2, $3)`, [newId(), s.vip.id, s.buyer.id]);
    const before = (await ledger(s.owner, s.orgId)).json().summary;

    const res = await cancel(s.owner, s.orgId, s.event.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(Object.keys(res.json())).toEqual(['event']);
    expect(res.json().event).toMatchObject({ id: s.event.id, status: 'cancelled' });
    expect(await count(`tickets WHERE status <> 'void'`)).toBe(0);
    expect(await count('waitlist_entries')).toBe(0);
    const statuses = async (id: string) => (await call('GET', `/api/orders/${id}`, s.owner)).json().order.status;
    expect(await statuses(s.paid.order.id)).toBe('refunded');
    expect(await statuses(other.order.id)).toBe('refunded');
    expect(await statuses(free.order.id)).toBe('refunded');
    expect(await statuses(pending.order.id)).toBe('cancelled');
    const refunds = await testPool().query(`SELECT order_id, amount_cents FROM ledger_entries WHERE type = 'refund' ORDER BY seq`);
    const restOfFirst = (await s.priceOf(s.paid.tickets[1]!.id)) + (await s.priceOf(s.paid.tickets[2]!.id));
    expect(refunds.rows.slice(1)).toEqual(expect.arrayContaining([
      { order_id: s.paid.order.id, amount_cents: restOfFirst }, { order_id: other.order.id, amount_cents: 5000 },
    ]));
    expect(refunds.rows).toHaveLength(3);
    const after = (await ledger(s.owner, s.orgId)).json().summary;
    expect(after.refunded_cents - before.refunded_cents).toBe(restOfFirst + 5000);
    const voidSum = (await testPool().query(`SELECT sum(price_cents)::int AS v FROM tickets`)).rows[0].v;
    expect(after.refunded_cents).toBe(voidSum);
    expect((await call('GET', `/api/events/${s.event.id}`)).statusCode).toBe(404);
  });

  it('X3: staff 403, outsider 404, already cancelled 409 event_cancelled, drafts and started events can be cancelled', async () => {
    const s = await setup();
    expect((await cancel(s.staff, s.orgId, s.event.id)).statusCode).toBe(403);
    expect((await cancel(s.outsider, s.orgId, s.event.id)).statusCode).toBe(404);
    expect((await cancel(undefined, s.orgId, s.event.id)).statusCode).toBe(401);
    expect((await cancel(s.owner, s.orgId, 'nope')).statusCode).toBe(404);
    expect((await cancel(s.owner, s.orgId, s.event.id)).statusCode).toBe(200);
    const again = await cancel(s.owner, s.orgId, s.event.id);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('event_cancelled');
    const draft = (await call('POST', `/api/orgs/${s.orgId}/events`, s.owner, {
      title: 'D', timezone: 'UTC', starts_at_local: '2020-01-01T10:00', ends_at_local: '2020-01-01T12:00',
    })).json().event;
    expect((await cancel(s.owner, s.orgId, draft.id)).statusCode).toBe(200);
    const refund = await s.refund(s.owner, s.paid.order.id, { ticket_ids: [s.paid.tickets[0]!.id] });
    expect(refund.statusCode).toBe(409);
  });

  it('X3: cancellation racing orders, payments and refunds leaves no live ticket and a balanced ledger', async () => {
    const s = await setup();
    const buyers = await Promise.all(Array.from({ length: 6 }, () => seedUser()));
    const pending = await Promise.all(buyers.map((u) => buy(s.event.id, u, [{ ticket_type_id: s.ga.id, quantity: 1 }], false)));
    const results = await Promise.all([
      ...pending.map((p, i) => call('POST', `/api/orders/${p.order.id}/pay`, buyers[i], { card_number: GOOD })),
      s.refund(s.owner, s.paid.order.id, { ticket_ids: [s.paid.tickets[0]!.id] }),
      cancel(s.owner, s.orgId, s.event.id),
    ]);
    expect(results.filter((r) => r.statusCode >= 500)).toEqual([]);
    expect(await count(`tickets WHERE status <> 'void'`)).toBe(0);
    const summary = (await ledger(s.owner, s.orgId)).json().summary;
    expect(summary.net_cents).toBe(0);
  });
});

describe('AD11 leads: refunds and ledger', () => {
  async function teamSetup() {
    const s = await setup();
    const lead = await seedUser();
    const member = await seedUser();
    await testPool().query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'staff'), ($1, $3, 'staff')`,
      [s.orgId, lead.id, member.id]);
    const music = await seedTeam(s.orgId, 'Music');
    const sports = await seedTeam(s.orgId, 'Sports');
    await joinTeam(music, lead.id, 'lead');
    await joinTeam(music, member.id, 'member');
    await testPool().query('UPDATE events SET team_id = $2 WHERE id = $1', [s.event.id, music]);
    const other = await seedPublishedEvent(() => app, [{ name: 'GA', price_cents: 1000, quantity: 5 }]);
    await testPool().query('UPDATE events SET org_id = $2, team_id = $3 WHERE id = $1', [other.event.id, s.orgId, sports]);
    const sportsOrder = await buy(other.event.id, s.buyer, [{ ticket_type_id: other.tts[0]!.id, quantity: 1 }]);
    return { ...s, lead, member, sportsOrder };
  }

  it('AD11: a lead refunds orders of events they lead; a plain member gets 403; an event they cannot see is 404', async () => {
    const s = await teamSetup();
    expect((await s.refund(s.member, s.paid.order.id, { ticket_ids: [s.paid.tickets[0]!.id] })).statusCode).toBe(403);
    expect((await s.refund(s.lead, s.paid.order.id, { ticket_ids: [s.paid.tickets[0]!.id] })).statusCode).toBe(201);
    const hidden = await s.refund(s.lead, s.sportsOrder.order.id, { ticket_ids: [s.sportsOrder.tickets[0]!.id] });
    expect(hidden.statusCode).toBe(404);
  });

  it('AD11: a lead sees only ledger entries for events they lead, and the summary covers the same entries', async () => {
    const s = await teamSetup();
    const res = await ledger(s.lead, s.orgId);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().items.map((e: { order_id: string }) => e.order_id)).toEqual([s.paid.order.id]);
    expect(res.json().summary).toEqual({ gross_cents: 10000, refunded_cents: 0, net_cents: 10000 });
    expect((await ledger(s.member, s.orgId)).statusCode).toBe(403);
    expect((await ledger(s.owner, s.orgId)).json().summary.gross_cents).toBe(11000);
  });

  it('AD11: leads still cannot cancel events (owner only)', async () => {
    const s = await teamSetup();
    expect((await call('POST', `/api/orgs/${s.orgId}/events/${s.event.id}/cancel`, s.lead)).statusCode).toBe(403);
  });
});

describe('R1/X3 role re-checked under the event lock', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function demoteWhileHoldingEvent(eventId: string, orgId: string, userId: string, run: () => Promise<{ statusCode: number }>) {
    const hold = await testPool().connect();
    try {
      await hold.query('BEGIN');
      await hold.query('SELECT 1 FROM events WHERE id = $1 FOR UPDATE', [eventId]);
      const pending = run();
      await sleep(300);
      await testPool().query(`UPDATE memberships SET role = 'staff' WHERE org_id = $1 AND user_id = $2`, [orgId, userId]);
      await hold.query('COMMIT');
      return await pending;
    } finally {
      hold.release();
    }
  }

  it('R1: an owner demoted while their refund waits gets 403 and nothing is refunded', async () => {
    const s = await setup();
    const owner2 = await seedUser();
    await testPool().query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [s.orgId, owner2.id]);
    const res = await demoteWhileHoldingEvent(s.event.id, s.orgId, owner2.id,
      () => s.refund(owner2, s.paid.order.id, { ticket_ids: [s.paid.tickets[0]!.id] }));
    expect(res.statusCode).toBe(403);
    expect(await count('refunds')).toBe(0);
  });

  it('X3: an owner demoted while their cancel waits gets 403 and the event is not cancelled', async () => {
    const s = await setup();
    const owner2 = await seedUser();
    await testPool().query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [s.orgId, owner2.id]);
    const res = await demoteWhileHoldingEvent(s.event.id, s.orgId, owner2.id,
      () => call('POST', `/api/orgs/${s.orgId}/events/${s.event.id}/cancel`, owner2));
    expect(res.statusCode).toBe(403);
    expect((await call('GET', `/api/events/${s.event.id}`)).statusCode).toBe(200);
  });

  it('R6: a finished refund replays its 201 even after the event was cancelled', async () => {
    const s = await setup();
    const body = { ticket_ids: [s.paid.tickets[0]!.id] };
    const first = await s.refund(s.owner, s.paid.order.id, body, 'replay');
    await call('POST', `/api/orgs/${s.orgId}/events/${s.event.id}/cancel`, s.owner);
    const again = await s.refund(s.owner, s.paid.order.id, body, 'replay');
    expect(again.statusCode).toBe(201);
    expect(again.body).toBe(first.body);
  });
});
