import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, EVENT_BODY, seedTenant, setStatus, TICKET_BODY } from '../helpers/events.js';
import { seedOrg, type TestUser } from '../helpers/fixtures.js';

let app: FastifyInstance;
const call = caller(() => app);
const EVENT_KEYS = [
  'cover_url', 'created_at', 'description', 'ends_at', 'ends_at_local', 'id', 'org_id',
  'starts_at', 'starts_at_local', 'status', 'team_id', 'timezone', 'title',
];

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

async function createEvent(base: string, u: TestUser, over: Record<string, unknown> = {}) {
  const res = await call('POST', base, u, { ...EVENT_BODY, ...over });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().event;
}
const addTicketType = (base: string, eventId: string, u: TestUser) =>
  call('POST', `${base}/${eventId}/ticket-types`, u, TICKET_BODY);

describe('E1 create event', () => {
  it('E1: owner and staff get 201 {event} with status draft', async () => {
    const t = await seedTenant();
    for (const u of [t.owner, t.staff]) {
      const res = await call('POST', t.base, u, EVENT_BODY);
      expect(res.statusCode).toBe(201);
      const { event } = res.json();
      expect(Object.keys(res.json())).toEqual(['event']);
      expect(Object.keys(event).sort()).toEqual(EVENT_KEYS);
      expect(event).toMatchObject({
        ...EVENT_BODY,
        org_id: t.orgId,
        team_id: null,
        status: 'draft',
        cover_url: null,
        starts_at: '2027-06-10T23:00:00.000Z',
        ends_at: '2027-06-11T02:00:00.000Z',
      });
    }
  });

  it('E1: trims strings, allows an empty description and enforces lengths', async () => {
    const t = await seedTenant();
    const ok = await createEvent(t.base, t.owner, { title: '  Show  ', description: '' });
    expect(ok).toMatchObject({ title: 'Show', description: '' });
    await createEvent(t.base, t.owner, { title: 'x'.repeat(200), description: 'y'.repeat(5000) });
    for (const over of [{ title: '' }, { title: '   ' }, { title: 'x'.repeat(201) }, { description: 'y'.repeat(5001) }]) {
      const res = await call('POST', t.base, t.owner, { ...EVENT_BODY, ...over });
      expect(res.statusCode, JSON.stringify(over).slice(0, 40)).toBe(400);
    }
  });

  it('E1: missing, wrong-typed, unknown fields and bad JSON are 400', async () => {
    const t = await seedTenant();
    const bad: unknown[] = ['{bad', [], { ...EVENT_BODY, status: 'published' }, { ...EVENT_BODY, org_id: 'x' }];
    for (const key of Object.keys(EVENT_BODY).filter((k) => k !== 'description')) {
      const missing: Record<string, unknown> = { ...EVENT_BODY };
      delete missing[key];
      bad.push(missing, { ...EVENT_BODY, [key]: 5 }, { ...EVENT_BODY, [key]: null });
    }
    for (const body of bad) {
      const res = await call('POST', t.base, t.owner, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });

  it('E1: description is optional and defaults to empty (D40); wrong type is still 400', async () => {
    const t = await seedTenant();
    const { description: _omit, ...rest } = EVENT_BODY;
    const res = await call('POST', t.base, t.owner, rest);
    expect(res.statusCode).toBe(201);
    expect(res.json().event.description).toBe('');
    for (const description of [5, null, false]) {
      expect((await call('POST', t.base, t.owner, { ...EVENT_BODY, description })).statusCode).toBe(400);
    }
  });

  it('E1: a NUL character is 400, never 500', async () => {
    const t = await seedTenant();
    for (const key of ['title', 'description', 'timezone']) {
      const res = await call('POST', t.base, t.owner, { ...EVENT_BODY, [key]: 'a\u0000b' });
      expect(res.statusCode, key).toBe(400);
    }
  });

  it('E1: 401 without a token, 404 for non-members and unknown orgs, before body checks', async () => {
    const t = await seedTenant();
    expect((await call('POST', t.base, undefined, '{bad')).statusCode).toBe(401);
    expect((await call('POST', t.base, t.outsider, '{bad')).statusCode).toBe(404);
    expect((await call('POST', `/api/orgs/${newId()}/events`, t.owner, EVENT_BODY)).statusCode).toBe(404);
  });
});

describe('E2/E3 time zone and local format', () => {
  it('E2: unknown or offset-style time zones are 400 validation_error', async () => {
    const t = await seedTenant();
    for (const timezone of ['Mars/Olympus', 'Toronto', '', '+05:00', '-04:00', 'America/Toronto ; drop']) {
      const res = await call('POST', t.base, t.owner, { ...EVENT_BODY, timezone });
      expect(res.statusCode, timezone).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    await createEvent(t.base, t.owner, { timezone: 'UTC' });
  });

  it('E3: offsets, Z, spaces, impossible dates and 24:00 are 400 validation_error', async () => {
    const t = await seedTenant();
    for (const value of ['2027-06-10T19:00Z', '2027-06-10T19:00-04:00', '2027-06-10 19:00', '2027-06-10',
      '2027-02-30T10:00', '2027-13-01T10:00', '2027-06-10T24:00', '2027-06-10T19:60', '0000-01-01T00:00',
      '2027-06-10T19:00:00.000']) {
      const res = await call('POST', t.base, t.owner, { ...EVENT_BODY, starts_at_local: value });
      expect(res.statusCode, value).toBe(400);
      expect(res.json().error.code, value).toBe('validation_error');
    }
  });

  it('E3: years past 9998 are 400, so UTC output always keeps the YYYY-MM-DDTHH:mm:ss.sssZ shape', async () => {
    const t = await seedTenant();
    const far = { timezone: 'Pacific/Pago_Pago', starts_at_local: '9999-12-31T20:00', ends_at_local: '9999-12-31T22:00' };
    const res = await call('POST', t.base, t.owner, { ...EVENT_BODY, ...far });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
    const ok = await createEvent(t.base, t.owner, { starts_at_local: '9998-12-31T10:00', ends_at_local: '9998-12-31T12:00' });
    expect(ok.starts_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('E2: time zone names are stored in canonical IANA casing', async () => {
    const t = await seedTenant();
    expect((await createEvent(t.base, t.owner, { timezone: 'america/toronto' })).timezone).toBe('America/Toronto');
    expect((await createEvent(t.base, t.owner, { timezone: 'utc' })).timezone).toBe('UTC');
    const e = await createEvent(t.base, t.owner);
    const res = await call('PATCH', `${t.base}/${e.id}`, t.owner, { timezone: 'EUROPE/LONDON' });
    expect(res.json().event.timezone).toBe('Europe/London');
  });

  it('E3: seconds are optional and local times are echoed exactly as sent', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner, { starts_at_local: '2027-06-10T19:00:30' });
    expect(event.starts_at_local).toBe('2027-06-10T19:00:30');
    expect(event.ends_at_local).toBe('2027-06-10T22:00');
    expect(event.starts_at).toBe('2027-06-10T23:00:30.000Z');
  });
});

describe('E4/E5/E6 DST and ordering', () => {
  it('E4: a skipped local time is 400 invalid_local_time (start or end)', async () => {
    const t = await seedTenant();
    for (const over of [
      { starts_at_local: '2027-03-14T02:30', ends_at_local: '2027-03-14T05:00' },
      { starts_at_local: '2027-03-14T01:00', ends_at_local: '2027-03-14T02:00' },
      { timezone: 'Europe/London', starts_at_local: '2027-03-28T01:30', ends_at_local: '2027-03-28T05:00' },
    ]) {
      const res = await call('POST', t.base, t.owner, { ...EVENT_BODY, ...over });
      expect(res.statusCode, JSON.stringify(over)).toBe(400);
      expect(res.json().error.code).toBe('invalid_local_time');
    }
  });

  it('E5: a repeated local time resolves to the earlier occurrence', async () => {
    const t = await seedTenant();
    const cases = [
      ['America/Toronto', '2027-11-07T01:30', '2027-11-07T05:30:00.000Z'],
      ['Europe/London', '2027-10-31T01:30', '2027-10-31T00:30:00.000Z'],
      ['Australia/Sydney', '2027-04-04T02:30', '2027-04-03T15:30:00.000Z'],
    ] as const;
    for (const [timezone, local, utc] of cases) {
      const event = await createEvent(t.base, t.owner, {
        timezone, starts_at_local: local, ends_at_local: '2027-12-01T00:00',
      });
      expect(event.starts_at, timezone).toBe(utc);
    }
  });

  it('E4/E5: half-hour and southern-hemisphere DST shifts', async () => {
    const t = await seedTenant();
    const lh = { timezone: 'Australia/Lord_Howe', ends_at_local: '2027-12-01T00:00' };
    const gap = await call('POST', t.base, t.owner, { ...EVENT_BODY, ...lh, starts_at_local: '2027-10-03T02:15' });
    expect(gap.json().error.code).toBe('invalid_local_time');
    expect((await createEvent(t.base, t.owner, { ...lh, starts_at_local: '2027-04-04T01:45' })).starts_at)
      .toBe('2027-04-03T14:45:00.000Z');
    const syd = await call('POST', t.base, t.owner, {
      ...EVENT_BODY, timezone: 'Australia/Sydney', starts_at_local: '2027-10-03T02:30', ends_at_local: '2027-12-01T00:00',
    });
    expect(syd.json().error.code).toBe('invalid_local_time');
  });

  it('E6: ends_at must be after starts_at', async () => {
    const t = await seedTenant();
    for (const ends_at_local of ['2027-06-10T19:00', '2027-06-10T18:59']) {
      const res = await call('POST', t.base, t.owner, { ...EVENT_BODY, ends_at_local });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });
});

describe('E7 list and get', () => {
  it('E7: members list all statuses, oldest first, paginated with a scoped cursor', async () => {
    const t = await seedTenant();
    const ids: string[] = [];
    for (const title of ['One', 'Two', 'Three']) ids.push((await createEvent(t.base, t.owner, { title })).id);
    await setStatus(ids[1] as string, 'published');
    await setStatus(ids[2] as string, 'cancelled');
    const p1 = (await call('GET', `${t.base}?limit=2`, t.staff)).json();
    expect(p1.items.map((e: { id: string }) => e.id)).toEqual(ids.slice(0, 2));
    expect(Object.keys(p1.items[0]).sort()).toEqual(EVENT_KEYS);
    const p2 = (await call('GET', `${t.base}?limit=2&cursor=${p1.next_cursor}`, t.owner)).json();
    expect(p2).toMatchObject({ items: [{ id: ids[2], status: 'cancelled' }], next_cursor: null });
    const other = await seedOrg([{ user: t.owner, role: 'owner' }]);
    const cross = await call('GET', `/api/orgs/${other}/events?cursor=${p1.next_cursor}`, t.owner);
    expect(cross.statusCode).toBe(400);
    expect((await call('GET', `/api/orgs/${other}/events`, t.owner)).json()).toEqual({ items: [], next_cursor: null });
  });

  it('E7: get returns {event, ticket_types} for any status', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const empty = await call('GET', `${t.base}/${event.id}`, t.staff);
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ event, ticket_types: [] });
    await addTicketType(t.base, event.id, t.owner);
    await setStatus(event.id, 'cancelled');
    const res = (await call('GET', `${t.base}/${event.id}`, t.owner)).json();
    expect(res.ticket_types).toHaveLength(1);
    expect(res.event.status).toBe('cancelled');
  });

  it('E7: cross-org, unknown and malformed ids are 404; no token is 401', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const other = await seedOrg([{ user: t.outsider, role: 'owner' }]);
    for (const [u, url] of [
      [t.outsider, `${t.base}/${event.id}`],
      [t.outsider, `/api/orgs/${other}/events/${event.id}`],
      [t.owner, `${t.base}/${newId()}`],
      [t.owner, `${t.base}/nope`],
      [t.outsider, `${t.base}?limit=0`],
    ] as const) {
      const res = await call('GET', url, u);
      expect(res.statusCode, url).toBe(404);
    }
    expect((await call('GET', t.base)).statusCode).toBe(401);
  });
});

describe('E8 patch event', () => {
  it('E8: changes only the fields sent; an empty body changes nothing', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const res = await call('PATCH', `${t.base}/${event.id}`, t.staff, { title: 'Renamed' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ event: { ...event, title: 'Renamed' } });
    const same = await call('PATCH', `${t.base}/${event.id}`, t.owner, {});
    expect(same.json()).toEqual({ event: { ...event, title: 'Renamed' } });
  });

  it('E8: changing the time zone recomputes UTC from the stored local times', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const res = await call('PATCH', `${t.base}/${event.id}`, t.owner, { timezone: 'Europe/London' });
    expect(res.json().event).toMatchObject({ starts_at: '2027-06-10T18:00:00.000Z', ends_at: '2027-06-10T21:00:00.000Z' });
  });

  it('E8: merged values are re-validated (end order, DST gap)', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const url = `${t.base}/${event.id}`;
    expect((await call('PATCH', url, t.owner, { ends_at_local: '2027-06-10T18:00' })).statusCode).toBe(400);
    expect((await call('PATCH', url, t.owner, { starts_at_local: '2027-06-11T00:00' })).statusCode).toBe(400);
    const gap = await call('PATCH', url, t.owner, { starts_at_local: '2027-03-14T02:30' });
    expect(gap.json().error.code).toBe('invalid_local_time');
    expect((await call('GET', url, t.owner)).json().event).toEqual(event);
  });

  it('E8: bad or unknown fields are 400; published events stay editable (D16)', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const url = `${t.base}/${event.id}`;
    for (const body of [{ title: '' }, { title: null }, { timezone: 'Nope/Zone' }, { status: 'published' }, '{bad']) {
      expect((await call('PATCH', url, t.owner, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    await setStatus(event.id, 'published');
    expect((await call('PATCH', url, t.owner, { title: 'Still editable' })).statusCode).toBe(200);
  });

  it('E8: 401, then 404 for another org, before body checks', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const other = await seedOrg([{ user: t.outsider, role: 'owner' }]);
    expect((await call('PATCH', `${t.base}/${event.id}`, undefined, '{bad')).statusCode).toBe(401);
    expect((await call('PATCH', `${t.base}/${event.id}`, t.outsider, '{bad')).statusCode).toBe(404);
    expect((await call('PATCH', `/api/orgs/${other}/events/${event.id}`, t.outsider, { title: 'x' })).statusCode).toBe(404);
  });
});

describe('E9 publish', () => {
  it('E9: needs a ticket type, then publishes; repeating it is a 200 no-op', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const url = `${t.base}/${event.id}/publish`;
    const none = await call('POST', url, t.owner);
    expect(none.statusCode).toBe(409);
    expect(none.json().error.code).toBe('no_ticket_types');
    await addTicketType(t.base, event.id, t.owner);
    const first = await call('POST', url, t.staff);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ event: { ...event, status: 'published' } });
    const again = await call('POST', url, t.owner);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
  });

  it('E9: 401, 404, then 400 for unknown body fields', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const url = `${t.base}/${event.id}/publish`;
    expect((await call('POST', url)).statusCode).toBe(401);
    expect((await call('POST', url, t.outsider)).statusCode).toBe(404);
    expect((await call('POST', `${t.base}/${newId()}/publish`, t.owner)).statusCode).toBe(404);
    expect((await call('POST', url, t.owner, { force: true })).statusCode).toBe(400);
  });
});

describe('E9 concurrency', () => {
  it('E9: concurrent publishes all return 200 published', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    await addTicketType(t.base, event.id, t.owner);
    const results = await Promise.all(Array.from({ length: 8 }, () => call('POST', `${t.base}/${event.id}/publish`, t.owner)));
    expect(results.map((r) => r.statusCode)).toEqual(Array(8).fill(200));
    expect(new Set(results.map((r) => r.json().event.status))).toEqual(new Set(['published']));
  });
});

describe('E10 cancelled events', () => {
  it('E10: edit, publish, ticket type add and edit are 409 event_cancelled', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    const tt = (await addTicketType(t.base, event.id, t.owner)).json().ticket_type;
    await setStatus(event.id, 'cancelled');
    const url = `${t.base}/${event.id}`;
    const results = [
      await call('PATCH', url, t.owner, { title: 'x' }),
      await call('PATCH', url, t.owner, {}),
      await call('POST', `${url}/publish`, t.owner),
      await call('POST', `${url}/ticket-types`, t.owner, TICKET_BODY),
      await call('PATCH', `${url}/ticket-types/${tt.id}`, t.owner, { name: 'x' }),
    ];
    for (const res of results) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('event_cancelled');
    }
  });

  it('E10: a bad body on a cancelled event is 400, not 409', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    await setStatus(event.id, 'cancelled');
    const url = `${t.base}/${event.id}`;
    expect((await call('PATCH', url, t.owner, { title: '' })).statusCode).toBe(400);
    expect((await call('PATCH', url, t.owner, { ends_at_local: '2027-06-10T01:00' })).statusCode).toBe(400);
    expect((await call('POST', `${url}/ticket-types`, t.owner, {})).statusCode).toBe(400);
  });
});

describe('E11/E12 public routes', () => {
  async function publicSetup() {
    const t = await seedTenant();
    const draft = await createEvent(t.base, t.owner, { title: 'Draft' });
    const live = await createEvent(t.base, t.owner, { title: 'Live' });
    const gone = await createEvent(t.base, t.owner, { title: 'Gone' });
    await addTicketType(t.base, live.id, t.owner);
    await setStatus(live.id, 'published');
    await setStatus(gone.id, 'cancelled');
    return { t, draft, live, gone };
  }

  it('E11: lists only published events, without auth', async () => {
    const { live } = await publicSetup();
    const res = await call('GET', '/api/events');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [{ ...live, status: 'published' }], next_cursor: null });
  });

  it('E11: ?org={slug} filters; unknown or odd slugs give an empty list', async () => {
    const { t, live } = await publicSetup();
    const other = await seedTenant();
    const second = await createEvent(other.base, other.owner);
    await setStatus(second.id, 'published');
    const { rows } = await testPool().query<{ slug: string }>('SELECT slug FROM orgs WHERE id = $1', [t.orgId]);
    const res = (await call('GET', `/api/events?org=${rows[0]?.slug}`)).json();
    expect(res.items.map((e: { id: string }) => e.id)).toEqual([live.id]);
    for (const slug of ['no-such-org', '%00', 'UPPER', '', "x'%20OR%201=1"]) {
      const empty = await call('GET', `/api/events?org=${slug}`);
      expect(empty.statusCode, slug).toBe(200);
      expect(empty.json()).toEqual({ items: [], next_cursor: null });
    }
  });

  it('E11: paginates oldest first; bad limit, forged or other-filter cursor is 400', async () => {
    const t = await seedTenant();
    const ids: string[] = [];
    for (const title of ['A', 'B', 'C']) {
      const e = await createEvent(t.base, t.owner, { title });
      await setStatus(e.id, 'published');
      ids.push(e.id);
    }
    const p1 = (await call('GET', '/api/events?limit=2')).json();
    const p2 = (await call('GET', `/api/events?limit=2&cursor=${p1.next_cursor}`)).json();
    expect([...p1.items, ...p2.items].map((e: { id: string }) => e.id)).toEqual(ids);
    expect((await call('GET', '/api/events?limit=0')).statusCode).toBe(400);
    expect((await call('GET', '/api/events?limit=1000')).json().items).toHaveLength(3);
    expect((await call('GET', `${t.base}?limit=1000`, t.owner)).statusCode).toBe(200);
    expect((await call('GET', '/api/events?cursor=x.y')).statusCode).toBe(400);
    expect((await call('GET', `/api/events?org=abc&cursor=${p1.next_cursor}`)).statusCode).toBe(400);
    expect((await call('GET', '/api/events?org=a&org=b')).statusCode).toBe(400);
  });

  it('E12: published events return {event, ticket_types}; everything else is 404', async () => {
    const { t, draft, live, gone } = await publicSetup();
    const res = await call('GET', `/api/events/${live.id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().event).toEqual({ ...live, status: 'published' });
    expect(res.json().ticket_types).toHaveLength(1);
    for (const id of [draft.id, gone.id, newId(), 'nope']) {
      const missing = await call('GET', `/api/events/${id}`);
      expect(missing.statusCode, id).toBe(404);
      expect(missing.json().error.code).toBe('not_found');
    }
    expect((await call('GET', `/api/events/${draft.id}`, t.owner)).statusCode).toBe(404);
  });
});

describe('T6 no delete', () => {
  it('T6: there is no event delete route', async () => {
    const t = await seedTenant();
    const event = await createEvent(t.base, t.owner);
    expect((await call('DELETE', `${t.base}/${event.id}`, t.owner)).statusCode).toBe(404);
    expect((await call('GET', `${t.base}/${event.id}`, t.owner)).statusCode).toBe(200);
  });
});
