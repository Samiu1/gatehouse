import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, EVENT_BODY, TICKET_BODY } from '../helpers/events.js';
import { bearer, seedOrg, seedUser } from '../helpers/fixtures.js';
import { joinTeam, seedTeam } from '../helpers/teams.js';

let app: FastifyInstance;
const call = caller(() => app);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

async function setup() {
  const owner = await seedUser();
  const owner2 = await seedUser();
  const staff = await seedUser();
  const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: owner2, role: 'owner' }, { user: staff, role: 'staff' }]);
  const a = await seedTeam(orgId, 'A');
  const b = await seedTeam(orgId, 'B');
  await joinTeam(a, staff.id);
  return { owner, owner2, staff, orgId, a, b, base: `/api/orgs/${orgId}` };
}

/** Hold the org row lock on another connection; run `during` inside that transaction before committing. */
async function holdOrg(orgId: string) {
  const client = await testPool().connect();
  await client.query('BEGIN');
  await client.query('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId]);
  return {
    client,
    async commit() {
      await client.query('COMMIT');
      client.release();
    },
  };
}

describe('AD5 lock order under mixed load', () => {
  it('AD5: orders, event moves, team creates and ticket-type edits at once never deadlock (no 500)', async () => {
    const s = await setup();
    const event = (await call('POST', `${s.base}/events`, s.owner, { ...EVENT_BODY, team_id: s.a })).json().event;
    const tt = (await call('POST', `${s.base}/events/${event.id}/ticket-types`, s.owner, { ...TICKET_BODY, quantity: 1000 })).json().ticket_type;
    await call('POST', `${s.base}/events/${event.id}/publish`, s.owner);
    const buyers = await Promise.all(Array.from({ length: 40 }, () => seedUser()));
    const reqs: Promise<{ statusCode: number; body: string }>[] = [];
    for (let i = 0; i < 40; i++) {
      reqs.push(app.inject({
        method: 'POST', url: `/api/events/${event.id}/orders`,
        headers: { ...bearer(buyers[i]!), 'content-type': 'application/json', 'idempotency-key': `k${i}` },
        payload: JSON.stringify({ items: [{ ticket_type_id: tt.id, quantity: 1 }] }),
      }));
      reqs.push(call('PATCH', `${s.base}/events/${event.id}`, s.owner, { title: `T${i}`, team_id: i % 2 ? s.a : s.b }));
      reqs.push(call('POST', `${s.base}/teams`, s.owner, { name: `C${i}`, parent_team_id: i % 2 ? s.a : s.b }));
      reqs.push(call('PATCH', `${s.base}/events/${event.id}/ticket-types/${tt.id}`, s.owner, { name: `N${i}` }));
    }
    const results = await Promise.all(reqs);
    const errors = results.filter((r) => r.statusCode >= 500);
    expect(errors.map((r) => r.body)).toEqual([]);
  }, 60_000);

  it('AD5: an event PATCH waiting on an order\'s event lock never deadlocks with a team create', async () => {
    const s = await setup();
    const event = (await call('POST', `${s.base}/events`, s.owner, { ...EVENT_BODY, team_id: s.a })).json().event;
    // Stand-in for createOrder: key-share the event, then (later) touch the org row through a foreign key.
    const order = await testPool().connect();
    try {
      await order.query('BEGIN');
      await order.query('SELECT 1 FROM events WHERE id = $1 FOR KEY SHARE', [event.id]);
      const patch = call('PATCH', `${s.base}/events/${event.id}`, s.owner, { title: 'x', team_id: s.b });
      await sleep(150);
      const team = call('POST', `${s.base}/teams`, s.owner, { name: 'Child', parent_team_id: s.a });
      await sleep(150);
      await order.query('SELECT 1 FROM orgs WHERE id = $1 FOR KEY SHARE', [s.orgId]);
      await order.query('COMMIT');
      const [p, t] = await Promise.all([patch, team]);
      expect([p.statusCode, t.statusCode]).toEqual([200, 201]);
    } finally {
      order.release();
    }
  }, 20_000);

  it('AD4/AD5: deleting a team while events are attached to it: never both succeed, never 500', async () => {
    for (let i = 0; i < 10; i++) {
      await resetDb();
      const s = await setup();
      const [del, create] = await Promise.all([
        call('DELETE', `${s.base}/teams/${s.b}`, s.owner),
        call('POST', `${s.base}/events`, s.owner, { ...EVENT_BODY, team_id: s.b }),
      ]);
      expect([del.statusCode, create.statusCode].sort()).toSatisfy(
        (c: number[]) => JSON.stringify(c) === '[201,409]' || JSON.stringify(c) === '[204,404]',
      );
    }
  });
});

describe('C8 malformed ids in team routes', () => {
  it('C8: NUL or malformed team and user ids are 404, never 500', async () => {
    const s = await setup();
    const bad = 'a\u0000b';
    const results = [
      await call('POST', `${s.base}/teams`, s.owner, { name: 'X', parent_team_id: bad }),
      await call('PATCH', `${s.base}/teams/${s.a}`, s.owner, { parent_team_id: bad }),
      await call('POST', `${s.base}/events`, s.owner, { ...EVENT_BODY, team_id: bad }),
      await call('POST', `${s.base}/teams/${s.a}/members`, s.owner, { user_id: bad, role: 'member' }),
      await call('DELETE', `${s.base}/teams/${s.a}/members/a%00b`, s.owner),
      await call('GET', `${s.base}/teams/a%00b/members`, s.owner),
      await call('PATCH', `${s.base}/teams/a%00b`, s.owner, { name: 'x' }),
      await call('DELETE', `${s.base}/teams/a%00b`, s.owner),
    ];
    for (const res of results) {
      expect(res.statusCode, res.body).toBe(404);
      expect(res.json().error.code).toBe('not_found');
    }
  });
});

describe('AD2/AD3 role re-checked under the org lock', () => {
  it('AD2: an owner demoted while their root-team create waits gets 403', async () => {
    const s = await setup();
    const hold = await holdOrg(s.orgId);
    const create = call('POST', `${s.base}/teams`, s.owner2, { name: 'Root' });
    await sleep(300);
    await hold.client.query(`UPDATE memberships SET role = 'staff' WHERE org_id = $1 AND user_id = $2`, [s.orgId, s.owner2.id]);
    await hold.commit();
    expect((await create).statusCode).toBe(403);
  });

  it('AD3: an owner demoted while removing staff from their last team gets 403; staff keep the team', async () => {
    const s = await setup();
    const hold = await holdOrg(s.orgId);
    const remove = call('DELETE', `${s.base}/teams/${s.a}/members/${s.staff.id}`, s.owner2);
    await sleep(300);
    await hold.client.query(`UPDATE memberships SET role = 'staff' WHERE org_id = $1 AND user_id = $2`, [s.orgId, s.owner2.id]);
    await hold.commit();
    expect((await remove).statusCode).toBe(403);
    const { rowCount } = await testPool().query('SELECT 1 FROM team_memberships WHERE user_id = $1', [s.staff.id]);
    expect(rowCount).toBe(1);
  });

  it('AD2: an owner demoted while a team delete waits gets 403', async () => {
    const s = await setup();
    const hold = await holdOrg(s.orgId);
    const del = call('DELETE', `${s.base}/teams/${s.b}`, s.owner2);
    await sleep(300);
    await hold.client.query(`UPDATE memberships SET role = 'staff' WHERE org_id = $1 AND user_id = $2`, [s.orgId, s.owner2.id]);
    await hold.commit();
    expect((await del).statusCode).toBe(403);
  });
});
