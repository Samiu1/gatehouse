import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent, setStatus } from '../helpers/events.js';
import { bearer, seedHold, seedUser, type TestUser } from '../helpers/fixtures.js';

let app: FastifyInstance;
const call = caller(() => app);
const ORDER_KEYS = ['card_last4', 'created_at', 'event_id', 'expires_at', 'id', 'items', 'status', 'total_cents', 'user_id'];
const TICKET_KEYS = ['checked_in_at', 'code', 'created_at', 'event_id', 'holder_email', 'holder_name', 'id',
  'order_id', 'status', 'ticket_type_id'];

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

let keyCounter = 0;
function order(eventId: string, u: TestUser | undefined, body: unknown, key: string | null = `k-${++keyCounter}`) {
  return app.inject({
    method: 'POST',
    url: `/api/events/${eventId}/orders`,
    headers: {
      ...(u ? bearer(u) : {}),
      'content-type': 'application/json',
      ...(key === null ? {} : { 'idempotency-key': key }),
    },
    payload: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
const line = (ticket_type_id: string, quantity: number) => ({ ticket_type_id, quantity });
const setup = (tts?: Record<string, unknown>[], ev?: Record<string, unknown>) => seedPublishedEvent(() => app, tts, ev);

async function remaining(s: Awaited<ReturnType<typeof setup>>, i = 0): Promise<number> {
  return (await call('GET', `/api/events/${s.event.id}`)).json().ticket_types[i].remaining;
}
async function count(table: string): Promise<number> {
  const { rows } = await testPool().query(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0].n;
}
const tt0 = (s: { tts: { id: string }[] }) => (s.tts[0] as { id: string }).id;

describe('O1 create order', () => {
  it('O1/O8: 201 {order, tickets}; paid-for orders are pending, hold stock and expire after ORDER_HOLD_SECONDS', async () => {
    const s = await setup([{ price_cents: 2500, quantity: 10 }, { name: 'VIP', price_cents: 10000, quantity: 5 }]);
    const buyer = await seedUser();
    const before = Date.now();
    const res = await order(s.event.id, buyer, { items: [line(tt0(s), 2), line(s.tts[1]!.id, 1)] });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['order', 'tickets']);
    expect(Object.keys(body.order).sort()).toEqual(ORDER_KEYS);
    expect(body.order).toMatchObject({
      user_id: buyer.id, event_id: s.event.id, status: 'pending', total_cents: 15000, card_last4: null,
    });
    expect(body.order.items).toEqual(
      expect.arrayContaining([
        { ticket_type_id: tt0(s), quantity: 2, unit_price_cents: 2500 },
        { ticket_type_id: s.tts[1]!.id, quantity: 1, unit_price_cents: 10000 },
      ]),
    );
    expect(body.order.items).toHaveLength(2);
    expect(body.tickets).toEqual([]);
    const expires = Date.parse(body.order.expires_at);
    expect(expires - before).toBeGreaterThanOrEqual(599_000);
    expect(expires - Date.now()).toBeLessThanOrEqual(600_000);
    expect(await remaining(s, 0)).toBe(8);
    expect(await remaining(s, 1)).toBe(4);
  });

  it('O2: draft, cancelled, unknown and malformed events are 404; no token is 401 first', async () => {
    const s = await setup();
    const draft = (await call('POST', s.base, s.owner, {
      title: 'Draft', timezone: 'UTC', starts_at_local: '2027-01-01T10:00', ends_at_local: '2027-01-01T11:00',
    })).json().event;
    const buyer = await seedUser();
    expect((await order(s.event.id, undefined, '{bad', null)).statusCode).toBe(401);
    const bogus = { id: buyer.id, email: buyer.email, token: 'x'.repeat(43) };
    expect((await order(s.event.id, bogus, { items: [line(tt0(s), 1)] })).statusCode).toBe(401);
    for (const id of [draft.id, newId(), 'nope']) {
      const res = await order(id, buyer, '{bad', null);
      expect(res.statusCode, id).toBe(404);
      expect(res.json().error.code).toBe('not_found');
    }
    await setStatus(s.event.id, 'cancelled');
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 1)] })).statusCode).toBe(404);
  });
});

describe('O3 and I1 validation', () => {
  it('O3: malformed items are 400 validation_error and hold nothing', async () => {
    const s = await setup();
    const other = await setup();
    const buyer = await seedUser();
    const id = tt0(s);
    for (const body of [
      {}, { items: [] }, { items: 'x' }, { items: null }, { items: [null] }, { items: [5] },
      { items: [line(id, 0)] }, { items: [line(id, -1)] }, { items: [line(id, 1.5)] },
      { items: [{ ticket_type_id: id, quantity: '2' }] }, { items: [{ ticket_type_id: id }] },
      { items: [{ quantity: 1 }] }, { items: [{ ticket_type_id: 5, quantity: 1 }] },
      { items: [{ ticket_type_id: id, quantity: 1, price_cents: 0 }] }, { items: [line(id, 1)], total_cents: 0 },
      { items: [line(tt0(other), 1)] }, { items: [line(newId(), 1)] }, { items: [line('nope', 1)] },
      { items: Array.from({ length: 101 }, () => line(id, 1)) }, '{bad', [],
    ]) {
      const res = await order(s.event.id, buyer, body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    expect(await count('orders')).toBe(0);
  });

  it('I1: Idempotency-Key is required, 1 to 255 printable ASCII characters', async () => {
    const s = await setup();
    const buyer = await seedUser();
    const body = { items: [line(tt0(s), 1)] };
    for (const key of [null, '', 'x'.repeat(256), 'café', 'tab\there']) {
      const res = await order(s.event.id, buyer, body, key);
      expect(res.statusCode, String(key)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    expect((await order(s.event.id, buyer, body, 'x'.repeat(255))).statusCode).toBe(201);
    expect((await order(s.event.id, buyer, body, ' ~!@#$%^&*()')).statusCode).toBe(201);
  });
});

describe('O4 max_per_order', () => {
  it('O4: lines for one ticket type are merged before the max_per_order check', async () => {
    const s = await setup([{ max_per_order: 10, quantity: 100 }]);
    const buyer = await seedUser();
    const over = await order(s.event.id, buyer, { items: [line(tt0(s), 6), line(tt0(s), 5)] });
    expect(over.statusCode).toBe(400);
    expect(over.json().error.code).toBe('max_per_order_exceeded');
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 11)] })).json().error.code).toBe('max_per_order_exceeded');
    const ok = await order(s.event.id, buyer, { items: [line(tt0(s), 6), line(tt0(s), 4)] });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().order.items).toEqual([{ ticket_type_id: tt0(s), quantity: 10, unit_price_cents: 2500 }]);
  });

  it('O4: max_per_order_exceeded (400) wins over sold_out (409)', async () => {
    const s = await setup([{ max_per_order: 2, quantity: 1 }]);
    const res = await order(s.event.id, await seedUser(), { items: [line(tt0(s), 3)] });
    expect(res.json().error.code).toBe('max_per_order_exceeded');
  });
});

describe('O5 sales window', () => {
  it('O5: before sales_start or after sales_end is 409 sales_closed', async () => {
    const s = await setup([
      { name: 'Later', sales_start: '2099-01-01T00:00:00Z' },
      { name: 'Over', sales_end: '2020-01-01T00:00:00Z' },
      { name: 'Open', sales_start: '2020-01-01T00:00:00Z', sales_end: '2099-01-01T00:00:00Z' },
    ]);
    const buyer = await seedUser();
    for (const i of [0, 1]) {
      const res = await order(s.event.id, buyer, { items: [line(s.tts[i]!.id, 1)] });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('sales_closed');
    }
    expect((await order(s.event.id, buyer, { items: [line(s.tts[2]!.id, 1)] })).statusCode).toBe(201);
  });

  it('O5: after the event has started, sales are closed even without sales_end', async () => {
    const s = await setup([{}], { timezone: 'UTC', starts_at_local: '2020-01-01T10:00', ends_at_local: '2099-01-01T10:00' });
    const res = await order(s.event.id, await seedUser(), { items: [line(tt0(s), 1)] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('sales_closed');
  });

  it('O5: sales_closed is checked before sold_out, and one closed line fails the whole order', async () => {
    const s = await setup([{ name: 'Gone', quantity: 1, sales_end: '2020-01-01T00:00:00Z' }, { name: 'Open' }]);
    await testPool().query(`INSERT INTO tickets (id, event_id, ticket_type_id, holder_email, holder_email_lower,
      holder_name, price_cents, code) VALUES ($1, $2, $3, 'a@b.co', 'a@b.co', 'A', 0, $4)`,
    [newId(), s.event.id, tt0(s), newId()]);
    const res = await order(s.event.id, await seedUser(), { items: [line(s.tts[1]!.id, 1), line(tt0(s), 1)] });
    expect(res.json().error.code).toBe('sales_closed');
    expect(await count('orders')).toBe(0);
  });
});

describe('O6/O7 inventory', () => {
  it('O6: all or nothing: one short line fails with 409 sold_out and holds nothing', async () => {
    const s = await setup([{ name: 'Plenty', quantity: 50 }, { name: 'Scarce', quantity: 2 }]);
    const res = await order(s.event.id, await seedUser(), { items: [line(tt0(s), 5), line(s.tts[1]!.id, 3)] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('sold_out');
    expect(await remaining(s, 0)).toBe(50);
    expect(await remaining(s, 1)).toBe(2);
    expect(await count('orders')).toBe(0);
    expect(await count('order_items')).toBe(0);
  });

  it('O6: live holds count against stock; overdue holds do not', async () => {
    const s = await setup([{ quantity: 5 }]);
    const hold = { orgId: s.orgId, eventId: s.event.id, ticketTypeId: tt0(s), userId: s.owner.id, quantity: 3 };
    await seedHold(hold, 600);
    await seedHold({ ...hold, quantity: 2 }, -1);
    const buyer = await seedUser();
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 3)] })).json().error.code).toBe('sold_out');
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 2)] })).statusCode).toBe(201);
    expect(await remaining(s)).toBe(0);
  });

  it('O7: 60 concurrent buyers for 10 tickets: exactly 10 succeed, never oversold', async () => {
    const s = await setup([{ quantity: 10 }]);
    const buyers = await Promise.all(Array.from({ length: 60 }, () => seedUser()));
    const results = await Promise.all(buyers.map((b) => order(s.event.id, b, { items: [line(tt0(s), 1)] })));
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(10);
    expect(codes.filter((c) => c === 409)).toHaveLength(50);
    expect(new Set(results.filter((r) => r.statusCode === 409).map((r) => r.json().error.code))).toEqual(new Set(['sold_out']));
    const { rows } = await testPool().query('SELECT COALESCE(sum(quantity), 0)::int AS n FROM order_items');
    expect(rows[0].n).toBe(10);
    expect(await remaining(s)).toBe(0);
  });

  it('O7: concurrent mixed-size orders across two ticket types never oversell either', async () => {
    const s = await setup([{ name: 'A', quantity: 7 }, { name: 'B', quantity: 7 }]);
    const buyers = await Promise.all(Array.from({ length: 30 }, () => seedUser()));
    await Promise.all(buyers.map((b, i) => order(s.event.id, b, {
      items: i % 2 ? [line(tt0(s), 2), line(s.tts[1]!.id, 1)] : [line(s.tts[1]!.id, 3), line(tt0(s), 1)],
    })));
    const { rows } = await testPool().query<{ ticket_type_id: string; n: number }>(
      'SELECT ticket_type_id, sum(quantity)::int AS n FROM order_items GROUP BY ticket_type_id',
    );
    for (const r of rows) expect(r.n).toBeLessThanOrEqual(7);
  });
});

describe('T5/O7 quantity edits racing orders', () => {
  it('T5: lowering quantity while orders arrive never leaves consumed above quantity', async () => {
    for (let round = 0; round < 3; round++) {
      await resetDb();
      const s = await setup([{ quantity: 30 }]);
      const buyers = await Promise.all(Array.from({ length: 20 }, () => seedUser()));
      const url = `${s.base}/${s.event.id}/ticket-types/${tt0(s)}`;
      await Promise.all([
        ...buyers.map((b) => order(s.event.id, b, { items: [line(tt0(s), 1)] })),
        ...[12, 8, 15].map((quantity) => call('PATCH', url, s.owner, { quantity })),
      ]);
      const { rows } = await testPool().query<{ quantity: number; held: number }>(
        `SELECT tt.quantity, (SELECT COALESCE(sum(quantity), 0)::int FROM order_items) AS held FROM ticket_types tt`,
      );
      expect(rows[0]!.held).toBeLessThanOrEqual(rows[0]!.quantity);
    }
  });
});

describe('O8 hold timing', () => {
  it('O8: expires_at counts from when the order is placed, not from when the request started waiting', async () => {
    const s = await setup();
    const client = await testPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM ticket_types WHERE id = $1 FOR UPDATE', [tt0(s)]);
      const pending = order(s.event.id, await seedUser(), { items: [line(tt0(s), 1)] });
      await new Promise((r) => setTimeout(r, 1500));
      await client.query('COMMIT');
      const res = await pending;
      const done = Date.now();
      expect(Date.parse(res.json().order.expires_at) - done).toBeGreaterThan(599_000);
    } finally {
      client.release();
    }
  });

  it('O6: a hold that expires while the order waits for the lock no longer counts', async () => {
    const s = await setup([{ quantity: 1 }]);
    await seedHold({ orgId: s.orgId, eventId: s.event.id, ticketTypeId: tt0(s), userId: s.owner.id, quantity: 1 }, 1);
    const client = await testPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM ticket_types WHERE id = $1 FOR UPDATE', [tt0(s)]);
      const pending = order(s.event.id, await seedUser(), { items: [line(tt0(s), 1)] });
      await new Promise((r) => setTimeout(r, 1800));
      await client.query('COMMIT');
      expect((await pending).statusCode).toBe(201);
    } finally {
      client.release();
    }
  });
});

describe('O9 free orders', () => {
  it('O9: total 0 is paid at once with one ticket per unit and no ledger entry', async () => {
    const s = await setup([{ name: 'Free', price_cents: 0, quantity: 10 }]);
    const buyer = await seedUser('Buyer@Example.com');
    const res = await order(s.event.id, buyer, { items: [line(tt0(s), 3)] });
    expect(res.statusCode).toBe(201);
    const { order: o, tickets } = res.json();
    expect(o).toMatchObject({ status: 'paid', total_cents: 0, expires_at: null });
    expect(tickets).toHaveLength(3);
    for (const t of tickets) {
      expect(Object.keys(t).sort()).toEqual(TICKET_KEYS);
      expect(t).toMatchObject({
        order_id: o.id, event_id: s.event.id, ticket_type_id: tt0(s), holder_email: 'Buyer@Example.com',
        holder_name: 'Test User', status: 'valid', checked_in_at: null,
      });
      expect(t.code).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    }
    expect(new Set(tickets.map((t: { code: string }) => t.code)).size).toBe(3);
    expect(await count('ledger_entries')).toBe(0);
    expect(await remaining(s)).toBe(7);
  });
});

describe('I2-I5 idempotency', () => {
  it('I2: same key and same body (any line order or split) replays the original 201 and creates nothing', async () => {
    const s = await setup([{ name: 'A' }, { name: 'B' }]);
    const buyer = await seedUser();
    const [a, b] = [s.tts[0]!.id, s.tts[1]!.id];
    const first = await order(s.event.id, buyer, { items: [line(a, 2), line(b, 1)] }, 'same-key');
    expect(first.statusCode).toBe(201);
    for (const items of [[line(a, 2), line(b, 1)], [line(b, 1), line(a, 2)], [line(a, 1), line(b, 1), line(a, 1)]]) {
      const again = await order(s.event.id, buyer, { items }, 'same-key');
      expect(again.statusCode).toBe(201);
      expect(again.body).toBe(first.body);
    }
    expect(await count('orders')).toBe(1);
    expect(await remaining(s)).toBe(98);
  });

  it('I2: a replay returns the original body even after the order changed', async () => {
    const s = await setup();
    const buyer = await seedUser();
    const first = await order(s.event.id, buyer, { items: [line(tt0(s), 1)] }, 'k');
    await testPool().query(`UPDATE orders SET status = 'cancelled'`);
    const again = await order(s.event.id, buyer, { items: [line(tt0(s), 1)] }, 'k');
    expect(again.statusCode).toBe(201);
    expect(again.body).toBe(first.body);
  });

  it('I3: same key with a different body is 409 idempotency_conflict; keys are per user', async () => {
    const s = await setup([{ name: 'A' }, { name: 'B' }]);
    const other = await setup();
    const buyer = await seedUser();
    await order(s.event.id, buyer, { items: [line(tt0(s), 1)] }, 'k');
    for (const [eventId, items] of [
      [s.event.id, [line(tt0(s), 2)]],
      [s.event.id, [line(s.tts[1]!.id, 1)]],
      [s.event.id, [line(tt0(s), 1), line(s.tts[1]!.id, 1)]],
      [other.event.id, [line(tt0(other), 1)]],
    ] as const) {
      const res = await order(eventId, buyer, { items });
      const conflict = await order(eventId, buyer, { items }, 'k');
      expect(res.statusCode).toBe(201);
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().error.code).toBe('idempotency_conflict');
    }
    expect((await order(s.event.id, await seedUser(), { items: [line(tt0(s), 1)] }, 'k')).statusCode).toBe(201);
  });

  it('I3: a reused key with a different body that fails a 400 check gets the 400, not 409', async () => {
    const s = await setup([{ max_per_order: 2 }]);
    const other = await setup();
    const buyer = await seedUser();
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 1)] }, 'k')).statusCode).toBe(201);
    const over = await order(s.event.id, buyer, { items: [line(tt0(s), 3)] }, 'k');
    expect(over.statusCode).toBe(400);
    expect(over.json().error.code).toBe('max_per_order_exceeded');
    const foreign = await order(s.event.id, buyer, { items: [line(tt0(other), 1)] }, 'k');
    expect(foreign.statusCode).toBe(400);
    expect(foreign.json().error.code).toBe('validation_error');
  });

  it('I2: a replay still returns the original 201 after the event is cancelled; a new body gets 404', async () => {
    const s = await setup();
    const buyer = await seedUser();
    const first = await order(s.event.id, buyer, { items: [line(tt0(s), 1)] }, 'k');
    await setStatus(s.event.id, 'cancelled');
    const again = await order(s.event.id, buyer, { items: [line(tt0(s), 1)] }, 'k');
    expect(again.statusCode).toBe(201);
    expect(again.body).toBe(first.body);
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 2)] }, 'k')).statusCode).toBe(404);
    expect((await order(s.event.id, await seedUser(), { items: [line(tt0(s), 1)] }, 'k')).statusCode).toBe(404);
  });

  it('I3: concurrent requests with one key and different bodies create one order; losers get 409', async () => {
    const s = await setup();
    const buyer = await seedUser();
    const results = await Promise.all(
      [1, 2, 3, 4, 5, 1, 2, 3].map((q) => order(s.event.id, buyer, { items: [line(tt0(s), q)] }, 'mixed')),
    );
    expect(await count('orders')).toBe(1);
    const winner = results.find((r) => r.statusCode === 201)!;
    const qty = winner.json().order.items[0].quantity;
    for (const [i, r] of results.entries()) {
      expect(r.statusCode).toBe([1, 2, 3, 4, 5, 1, 2, 3][i] === qty ? 201 : 409);
    }
  });

  it('I4: failed requests (sold_out, max_per_order, validation) do not use up the key', async () => {
    const s = await setup([{ quantity: 1, max_per_order: 5 }]);
    const buyer = await seedUser();
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 2)] }, 'k')).json().error.code).toBe('sold_out');
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 9)] }, 'k')).json().error.code).toBe('max_per_order_exceeded');
    expect((await order(s.event.id, buyer, { items: [] }, 'k')).statusCode).toBe(400);
    const ok = await order(s.event.id, buyer, { items: [line(tt0(s), 1)] }, 'k');
    expect(ok.statusCode).toBe(201);
    await call('PATCH', `${s.base}/${s.event.id}/ticket-types/${tt0(s)}`, s.owner, { quantity: 10 });
    expect((await order(s.event.id, buyer, { items: [line(tt0(s), 1)] }, 'k')).body).toBe(ok.body);
  });

  it('I5: 15 concurrent requests with one key create exactly one order and all get the same 201', async () => {
    const s = await setup();
    const buyer = await seedUser();
    const results = await Promise.all(
      Array.from({ length: 15 }, () => order(s.event.id, buyer, { items: [line(tt0(s), 2)] }, 'race')),
    );
    expect(results.map((r) => r.statusCode)).toEqual(Array(15).fill(201));
    expect(new Set(results.map((r) => r.body)).size).toBe(1);
    expect(await count('orders')).toBe(1);
    expect(await remaining(s)).toBe(98);
  });

  it('I5: concurrent same key on a free order issues tickets once', async () => {
    const s = await setup([{ price_cents: 0 }]);
    const buyer = await seedUser();
    await Promise.all(Array.from({ length: 10 }, () => order(s.event.id, buyer, { items: [line(tt0(s), 2)] }, 'free')));
    expect(await count('tickets')).toBe(2);
  });

  it('I2: replaying a free order returns the same tickets and issues no more', async () => {
    const s = await setup([{ price_cents: 0 }]);
    const buyer = await seedUser();
    const first = await order(s.event.id, buyer, { items: [line(tt0(s), 2)] }, 'f');
    const again = await order(s.event.id, buyer, { items: [line(tt0(s), 2)] }, 'f');
    expect(again.body).toBe(first.body);
    expect(again.json().tickets).toHaveLength(2);
    expect(await count('tickets')).toBe(2);
  });
});
