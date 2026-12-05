import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, EVENT_BODY, setStatus, TICKET_BODY } from '../helpers/events.js';
import { bearer, seedOrg, seedUser, type TestUser } from '../helpers/fixtures.js';
import { joinTeam, seedTeam } from '../helpers/teams.js';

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

/**
 * Toronto > {Music, Sports}, Montreal. musician: member of Music. torontoLead: lead of Toronto.
 * free: staff in no team. One event per team plus one with no team, each with a ticket type.
 */
async function setup() {
  const owner = await seedUser();
  const musician = await seedUser();
  const torontoLead = await seedUser();
  const free = await seedUser();
  const buyer = await seedUser();
  const orgId = await seedOrg([
    { user: owner, role: 'owner' }, { user: musician, role: 'staff' },
    { user: torontoLead, role: 'staff' }, { user: free, role: 'staff' },
  ]);
  const toronto = await seedTeam(orgId, 'Toronto');
  const music = await seedTeam(orgId, 'Music', toronto);
  const sports = await seedTeam(orgId, 'Sports', toronto);
  const montreal = await seedTeam(orgId, 'Montreal');
  await joinTeam(music, musician.id);
  await joinTeam(toronto, torontoLead.id, 'lead');
  const base = `/api/orgs/${orgId}/events`;
  const ev: Record<string, string> = {};
  for (const [key, team] of [['none', null], ['toronto', toronto], ['music', music], ['sports', sports], ['montreal', montreal]] as const) {
    const res = await call('POST', base, owner, { ...EVENT_BODY, title: key, team_id: team });
    if (res.statusCode !== 201) throw new Error(res.body);
    ev[key] = res.json().event.id;
    await call('POST', `${base}/${ev[key]}/ticket-types`, owner, TICKET_BODY);
    await call('POST', `${base}/${ev[key]}/publish`, owner);
  }
  return { owner, musician, torontoLead, free, buyer, orgId, toronto, music, sports, montreal, base, ev };
}

const titles = async (base: string, u: TestUser) =>
  (await call('GET', `${base}?limit=100`, u)).json().items.map((e: { title: string }) => e.title).sort();

describe('AD6 team_id on events', () => {
  it('AD6: every event object carries team_id, including public routes', async () => {
    const s = await setup();
    const own = (await call('GET', `${s.base}/${s.ev.music}`, s.owner)).json().event;
    expect(own.team_id).toBe(s.music);
    expect((await call('GET', `/api/events/${s.ev.none}`)).json().event.team_id).toBeNull();
  });

  it('AD6: team_id of another org (or unknown) is 404; wrong type 400', async () => {
    const s = await setup();
    const other = await setup();
    expect((await call('POST', s.base, s.owner, { ...EVENT_BODY, team_id: other.music })).statusCode).toBe(404);
    expect((await call('POST', s.base, s.owner, { ...EVENT_BODY, team_id: 'nope' })).statusCode).toBe(404);
    expect((await call('POST', s.base, s.owner, { ...EVENT_BODY, team_id: 5 })).statusCode).toBe(400);
    expect((await call('PATCH', `${s.base}/${s.ev.none}`, s.owner, { team_id: other.music })).statusCode).toBe(404);
  });

  it('AD6: on create, staff in teams may set no team or a team they cover, else 403; staff in no team may set any', async () => {
    const s = await setup();
    const jazz = await seedTeam(s.orgId, 'Jazz', s.music);
    expect((await call('POST', s.base, s.musician, { ...EVENT_BODY, team_id: jazz })).statusCode).toBe(201);
    expect((await call('POST', s.base, s.musician, { ...EVENT_BODY, team_id: null })).statusCode).toBe(201);
    expect((await call('POST', s.base, s.musician, EVENT_BODY)).statusCode).toBe(201);
    for (const team of [s.toronto, s.sports]) {
      const res = await call('POST', s.base, s.musician, { ...EVENT_BODY, team_id: team });
      expect(res.statusCode).toBe(403);
    }
    expect((await call('POST', s.base, s.free, { ...EVENT_BODY, team_id: s.montreal })).statusCode).toBe(201);
  });

  it('AD6: moving an event: owner always; a lead of the current and the new team; leads never to null', async () => {
    const s = await setup();
    const move = (u: TestUser, id: string, team_id: string | null) => call('PATCH', `${s.base}/${id}`, u, { team_id });
    expect((await move(s.musician, s.ev.music, s.music)).statusCode).toBe(200);
    expect((await move(s.torontoLead, s.ev.music, s.sports)).statusCode).toBe(200);
    expect((await move(s.torontoLead, s.ev.sports, null)).statusCode).toBe(403);
    expect((await move(s.torontoLead, s.ev.music, s.montreal)).statusCode).toBe(403);
    expect((await move(s.torontoLead, s.ev.none, s.music)).statusCode).toBe(403);
    expect((await move(s.free, s.ev.none, s.music)).statusCode).toBe(403);
    expect((await move(s.owner, s.ev.montreal, null)).statusCode).toBe(200);
    expect((await move(s.owner, s.ev.none, s.montreal)).statusCode).toBe(200);
    const musicNow = (await call('GET', `${s.base}/${s.ev.music}`, s.owner)).json().event;
    expect(musicNow.team_id).toBe(s.sports);
  });

  it('AD6: a member who covers the event but does not lead it gets 403 when moving it', async () => {
    const s = await setup();
    const res = await call('PATCH', `${s.base}/${s.ev.music}`, s.musician, { team_id: null });
    expect(res.statusCode).toBe(403);
    expect((await call('PATCH', `${s.base}/${s.ev.music}`, s.musician, { title: 'Renamed' })).statusCode).toBe(200);
  });
});

describe('AD9/AD10 visibility', () => {
  it('AD9: a Toronto > Music member cannot see Toronto or Toronto > Sports events (404 everywhere)', async () => {
    const s = await setup();
    expect(await titles(s.base, s.musician)).toEqual(['music', 'none']);
    for (const key of ['toronto', 'sports', 'montreal']) {
      const id = s.ev[key] as string;
      const results = [
        await call('GET', `${s.base}/${id}`, s.musician),
        await call('PATCH', `${s.base}/${id}`, s.musician, { title: 'x' }),
        await call('POST', `${s.base}/${id}/publish`, s.musician),
        await call('POST', `${s.base}/${id}/ticket-types`, s.musician, TICKET_BODY),
      ];
      for (const res of results) expect(res.statusCode, key).toBe(404);
    }
    expect((await call('GET', `${s.base}/${s.ev.music}`, s.musician)).statusCode).toBe(200);
    expect((await call('GET', `${s.base}/${s.ev.none}`, s.musician)).statusCode).toBe(200);
  });

  it('AD9: ticket-type edits inside a hidden event are 404', async () => {
    const s = await setup();
    const tt = (await call('GET', `${s.base}/${s.ev.sports}`, s.owner)).json().ticket_types[0];
    expect((await call('PATCH', `${s.base}/${s.ev.sports}/ticket-types/${tt.id}`, s.musician, { name: 'x' })).statusCode).toBe(404);
  });

  it('AD9: an owner in a team still sees everything; staff in no team see everything', async () => {
    const s = await setup();
    await joinTeam(s.music, s.owner.id, 'member');
    const all = ['montreal', 'music', 'none', 'sports', 'toronto'];
    expect(await titles(s.base, s.owner)).toEqual(all);
    expect(await titles(s.base, s.free)).toEqual(all);
    expect((await call('GET', `${s.base}/${s.ev.montreal}`, s.owner)).statusCode).toBe(200);
  });

  it('AD9: a lead covers their whole subtree, never above it', async () => {
    const s = await setup();
    expect(await titles(s.base, s.torontoLead)).toEqual(['music', 'none', 'sports', 'toronto']);
  });

  it('AD9: staff removed from their last team by the owner see everything again', async () => {
    const s = await setup();
    expect((await call('GET', `${s.base}/${s.ev.montreal}`, s.musician)).statusCode).toBe(404);
    const res = await call('DELETE', `/api/orgs/${s.orgId}/teams/${s.music}/members/${s.musician.id}`, s.owner);
    expect(res.statusCode).toBe(204);
    expect((await call('GET', `${s.base}/${s.ev.montreal}`, s.musician)).statusCode).toBe(200);
    expect((await titles(s.base, s.musician))).toHaveLength(5);
  });

  it('AD9: public routes are not affected by teams', async () => {
    const s = await setup();
    expect((await call('GET', `/api/events/${s.ev.montreal}`)).statusCode).toBe(200);
    expect((await call('GET', `/api/events?limit=100`)).json().items).toHaveLength(5);
  });
});

describe('AD9/AD10 orders', () => {
  async function buy(s: Awaited<ReturnType<typeof setup>>, key: string, u: TestUser = s.buyer) {
    const ev = (await call('GET', `/api/events/${s.ev[key]}`)).json();
    const res = await app.inject({
      method: 'POST', url: `/api/events/${s.ev[key]}/orders`,
      headers: { ...bearer(u), 'content-type': 'application/json', 'idempotency-key': `${key}-${u.id}` },
      payload: JSON.stringify({ items: [{ ticket_type_id: ev.ticket_types[0].id, quantity: 1 }] }),
    });
    return res.json().order.id as string;
  }

  it('AD9: staff see orders only for events they can see; pay and cancel are 403 if visible, 404 if not', async () => {
    const s = await setup();
    const musicOrder = await buy(s, 'music');
    const sportsOrder = await buy(s, 'sports');
    expect((await call('GET', `/api/orders/${musicOrder}`, s.musician)).statusCode).toBe(200);
    expect((await call('GET', `/api/orders/${sportsOrder}`, s.musician)).statusCode).toBe(404);
    expect((await call('POST', `/api/orders/${musicOrder}/pay`, s.musician, { card_number: '4242424242424242' })).statusCode).toBe(403);
    expect((await call('POST', `/api/orders/${sportsOrder}/pay`, s.musician, { card_number: '4242424242424242' })).statusCode).toBe(404);
    expect((await call('POST', `/api/orders/${sportsOrder}/cancel`, s.musician)).statusCode).toBe(404);
    expect((await call('GET', `/api/orders/${sportsOrder}`, s.free)).statusCode).toBe(200);
  });

  it('AD9: buyers keep access to their own orders and tickets whatever their teams', async () => {
    const s = await setup();
    const own = await buy(s, 'sports', s.musician);
    expect((await call('GET', `/api/orders/${own}`, s.musician)).statusCode).toBe(200);
    expect((await call('POST', `/api/orders/${own}/pay`, s.musician, { card_number: '4242424242424242' })).statusCode).toBe(200);
    expect((await call('GET', '/api/me/orders', s.musician)).json().items).toHaveLength(1);
    expect((await call('GET', '/api/me/tickets', s.musician)).json().items).toHaveLength(1);
  });

  it('AD10: the org orders list only shows orders for events the caller can see', async () => {
    const s = await setup();
    for (const key of ['none', 'music', 'sports', 'montreal']) await buy(s, key);
    const ids = async (u: TestUser) => (await call('GET', `/api/orgs/${s.orgId}/orders?limit=100`, u)).json().items.length;
    expect(await ids(s.owner)).toBe(4);
    expect(await ids(s.free)).toBe(4);
    expect(await ids(s.musician)).toBe(2);
    expect(await ids(s.torontoLead)).toBe(3);
  });

  it('AD9: a cancelled event in a hidden team is still 404', async () => {
    const s = await setup();
    await setStatus(s.ev.sports as string, 'cancelled');
    expect((await call('GET', `${s.base}/${s.ev.sports}`, s.musician)).statusCode).toBe(404);
    const { rows } = await testPool().query('SELECT count(*)::int AS n FROM events');
    expect(rows[0].n).toBe(5);
  });
});
