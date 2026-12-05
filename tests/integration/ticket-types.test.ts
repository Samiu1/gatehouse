import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { closeTestPool, makeApp, resetDb } from '../helpers/app.js';
import { caller, EVENT_BODY, seedTenant, TICKET_BODY } from '../helpers/events.js';
import { seedHold, seedTickets } from '../helpers/fixtures.js';

let app: FastifyInstance;
const call = caller(() => app);

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

async function setup() {
  const t = await seedTenant();
  const event = (await call('POST', t.base, t.owner, EVENT_BODY)).json().event;
  const url = `${t.base}/${event.id}/ticket-types`;
  const create = (over: Record<string, unknown> = {}) => call('POST', url, t.owner, { ...TICKET_BODY, ...over });
  const remaining = async () =>
    (await call('GET', `${t.base}/${event.id}`, t.owner)).json().ticket_types[0].remaining;
  return { ...t, event, url, create, remaining };
}

describe('T1 create ticket type', () => {
  it('T1: owner and staff get 201 {ticket_type}; max_per_order defaults to 10', async () => {
    const s = await setup();
    for (const u of [s.owner, s.staff]) {
      const res = await call('POST', s.url, u, TICKET_BODY);
      expect(res.statusCode).toBe(201);
      expect(Object.keys(res.json())).toEqual(['ticket_type']);
      expect(res.json().ticket_type).toEqual({
        id: expect.any(String), event_id: s.event.id, name: 'General', price_cents: 2500, quantity: 100,
        remaining: 100, max_per_order: 10, sales_start: null, sales_end: null, created_at: expect.any(String),
      });
    }
  });

  it('T1: name is 1 to 200 characters; unknown or missing fields are 400', async () => {
    const s = await setup();
    for (const body of [
      { price_cents: 1, quantity: 1 }, { name: 'A', quantity: 1 }, { name: 'A', price_cents: 1 },
      { ...TICKET_BODY, name: '  ' }, { ...TICKET_BODY, name: 'x'.repeat(201) }, { ...TICKET_BODY, name: 'a\u0000' },
      { ...TICKET_BODY, remaining: 5 }, { ...TICKET_BODY, event_id: 'x' }, '{bad',
    ]) {
      const res = await call('POST', s.url, s.owner, body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });

  it('T1: 401, 404 (non-member, unknown event, event of another org), before body checks', async () => {
    const s = await setup();
    const other = await seedTenant();
    expect((await call('POST', s.url, undefined, '{bad')).statusCode).toBe(401);
    expect((await call('POST', s.url, s.outsider, '{bad')).statusCode).toBe(404);
    expect((await call('POST', `${s.base}/${newId()}/ticket-types`, s.owner, '{bad')).statusCode).toBe(404);
    expect((await call('POST', `${other.base}/${s.event.id}/ticket-types`, other.owner, TICKET_BODY)).statusCode).toBe(404);
  });
});

describe('T2 strict integers', () => {
  it('T2: accepts the bounds', async () => {
    const s = await setup();
    for (const over of [{ price_cents: 0 }, { price_cents: 100_000_000 }, { quantity: 1 }, { quantity: 1_000_000 },
      { max_per_order: 1 }, { max_per_order: 1000 }]) {
      expect((await s.create(over)).statusCode, JSON.stringify(over)).toBe(201);
    }
  });

  it('T2: out of range, floats, strings and null are 400', async () => {
    const s = await setup();
    for (const over of [{ price_cents: -1 }, { price_cents: 100_000_001 }, { price_cents: 1.5 }, { price_cents: '100' },
      { price_cents: null }, { quantity: 0 }, { quantity: 1_000_001 }, { quantity: 2.5 }, { quantity: '5' },
      { quantity: true }, { max_per_order: 0 }, { max_per_order: 1001 }, { max_per_order: '2' }, { max_per_order: null },
      { quantity: 1e300 }]) {
      const res = await s.create(over);
      expect(res.statusCode, JSON.stringify(over)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });
});

describe('T3 sales window', () => {
  it('T3: accepts UTC timestamps, either or both, and returns them in ISO Z form', async () => {
    const s = await setup();
    const res = await s.create({ sales_start: '2027-01-01T00:00:00Z', sales_end: '2027-02-01T12:30:00.500+00:00' });
    expect(res.json().ticket_type).toMatchObject({
      sales_start: '2027-01-01T00:00:00.000Z', sales_end: '2027-02-01T12:30:00.500Z',
    });
    expect((await s.create({ sales_end: '2027-02-01T00:00:00Z' })).statusCode).toBe(201);
    expect((await s.create({ sales_start: null, sales_end: null })).json().ticket_type.sales_start).toBeNull();
    // D14: a sales_end after the event start is accepted.
    expect((await s.create({ sales_end: '2028-01-01T00:00:00Z' })).statusCode).toBe(201);
  });

  it('T3: non-UTC, malformed or impossible timestamps are 400', async () => {
    const s = await setup();
    for (const value of ['2027-01-01T00:00:00', '2027-01-01T00:00:00-05:00', '2027-01-01', 'soon', '',
      '2027-02-30T00:00:00Z', '2027-01-01T24:00:00Z', 1_800_000_000]) {
      expect((await s.create({ sales_start: value })).statusCode, String(value)).toBe(400);
      expect((await s.create({ sales_end: value })).statusCode, String(value)).toBe(400);
    }
  });

  it('T3: sales_start >= sales_end is 400, also after merging a PATCH', async () => {
    const s = await setup();
    const at = '2027-01-02T00:00:00Z';
    expect((await s.create({ sales_start: at, sales_end: at })).statusCode).toBe(400);
    expect((await s.create({ sales_start: at, sales_end: '2027-01-01T00:00:00Z' })).statusCode).toBe(400);
    const tt = (await s.create({ sales_end: at })).json().ticket_type;
    const res = await call('PATCH', `${s.url}/${tt.id}`, s.owner, { sales_start: '2027-01-03T00:00:00Z' });
    expect(res.statusCode).toBe(400);
  });
});

describe('T4 remaining', () => {
  it('T4: subtracts valid and checked-in tickets and live holds only', async () => {
    const s = await setup();
    const tt = (await s.create({ quantity: 20 })).json().ticket_type;
    await seedTickets(s.event.id, tt.id, 3, 'valid');
    await seedTickets(s.event.id, tt.id, 2, 'checked_in');
    await seedTickets(s.event.id, tt.id, 4, 'void');
    const hold = { orgId: s.orgId, eventId: s.event.id, ticketTypeId: tt.id, userId: s.owner.id, quantity: 5 };
    await seedHold(hold, 600);
    await seedHold(hold, -5);
    await seedHold(hold, 600, 'cancelled');
    expect(await s.remaining()).toBe(10);
  });

  it('T4: never negative', async () => {
    const s = await setup();
    const tt = (await s.create({ quantity: 1 })).json().ticket_type;
    await seedTickets(s.event.id, tt.id, 3);
    expect(await s.remaining()).toBe(0);
  });
});

describe('T5 and patch ticket type', () => {
  it('T5: changes only the fields sent and can clear sales times with null', async () => {
    const s = await setup();
    const tt = (await s.create({ sales_end: '2027-02-01T00:00:00Z', max_per_order: 3 })).json().ticket_type;
    const res = await call('PATCH', `${s.url}/${tt.id}`, s.staff, { price_cents: 99 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ticket_type: { ...tt, price_cents: 99 } });
    const cleared = await call('PATCH', `${s.url}/${tt.id}`, s.owner, { sales_end: null });
    expect(cleared.json().ticket_type.sales_end).toBeNull();
  });

  it('T5: lowering quantity below sold plus held is 409 quantity_below_sold', async () => {
    const s = await setup();
    const tt = (await s.create({ quantity: 10 })).json().ticket_type;
    await seedTickets(s.event.id, tt.id, 3);
    await seedHold({ orgId: s.orgId, eventId: s.event.id, ticketTypeId: tt.id, userId: s.owner.id, quantity: 2 });
    const url = `${s.url}/${tt.id}`;
    const low = await call('PATCH', url, s.owner, { quantity: 4 });
    expect(low.statusCode).toBe(409);
    expect(low.json().error.code).toBe('quantity_below_sold');
    const exact = await call('PATCH', url, s.owner, { quantity: 5 });
    expect(exact.statusCode).toBe(200);
    expect(exact.json().ticket_type).toMatchObject({ quantity: 5, remaining: 0 });
  });

  it('T5: concurrent quantity patches leave one consistent value, never below consumed', async () => {
    const s = await setup();
    const tt = (await s.create({ quantity: 50 })).json().ticket_type;
    await seedTickets(s.event.id, tt.id, 10);
    const qs = [5, 9, 10, 20, 30, 8, 40, 12];
    const results = await Promise.all(qs.map((quantity) => call('PATCH', `${s.url}/${tt.id}`, s.owner, { quantity })));
    expect(results.map((r) => r.statusCode)).toEqual(qs.map((q) => (q < 10 ? 409 : 200)));
    const final = (await call('GET', `${s.base}/${s.event.id}`, s.owner)).json().ticket_types[0];
    expect(final.quantity).toBeGreaterThanOrEqual(10);
    expect(final.remaining).toBe(final.quantity - 10);
  });

  it('T5: overdue holds do not block lowering the quantity', async () => {
    const s = await setup();
    const tt = (await s.create({ quantity: 10 })).json().ticket_type;
    await seedHold({ orgId: s.orgId, eventId: s.event.id, ticketTypeId: tt.id, userId: s.owner.id, quantity: 8 }, -1);
    expect((await call('PATCH', `${s.url}/${tt.id}`, s.owner, { quantity: 1 })).statusCode).toBe(200);
  });

  it('T5: bad fields are 400; wrong event, org or id is 404', async () => {
    const s = await setup();
    const other = await setup();
    const tt = (await s.create()).json().ticket_type;
    const url = `${s.url}/${tt.id}`;
    for (const body of [{ quantity: 0 }, { quantity: null }, { name: '' }, { remaining: 1 }, '{bad']) {
      expect((await call('PATCH', url, s.owner, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await call('PATCH', url, undefined, '{bad')).statusCode).toBe(401);
    expect((await call('PATCH', url, s.outsider, '{bad')).statusCode).toBe(404);
    expect((await call('PATCH', `${s.url}/${newId()}`, s.owner, { name: 'x' })).statusCode).toBe(404);
    expect((await call('PATCH', `${other.url}/${tt.id}`, other.owner, { name: 'x' })).statusCode).toBe(404);
    expect((await call('PATCH', `${other.base}/${s.event.id}/ticket-types/${tt.id}`, other.owner, {})).statusCode).toBe(404);
  });
});
