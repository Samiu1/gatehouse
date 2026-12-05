import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller } from '../helpers/events.js';
import { seedOrg, seedUser, type TestUser } from '../helpers/fixtures.js';
import { joinTeam, seedEvent, seedTeam } from '../helpers/teams.js';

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

/** Org with owner, lead, member, plain staff and outsider; Toronto > {Music > Jazz, Sports}, Montreal. */
async function setup() {
  const owner = await seedUser();
  const lead = await seedUser();
  const member = await seedUser();
  const staff = await seedUser();
  const outsider = await seedUser();
  const orgId = await seedOrg([
    { user: owner, role: 'owner' }, { user: lead, role: 'staff' },
    { user: member, role: 'staff' }, { user: staff, role: 'staff' },
  ]);
  const toronto = await seedTeam(orgId, 'Toronto');
  const music = await seedTeam(orgId, 'Music', toronto);
  const jazz = await seedTeam(orgId, 'Jazz', music);
  const sports = await seedTeam(orgId, 'Sports', toronto);
  const montreal = await seedTeam(orgId, 'Montreal');
  await joinTeam(toronto, lead.id, 'lead');
  await joinTeam(music, member.id, 'member');
  const base = `/api/orgs/${orgId}/teams`;
  return { owner, lead, member, staff, outsider, orgId, toronto, music, jazz, sports, montreal, base };
}
const members = (base: string, teamId: string) => `${base}/${teamId}/members`;

async function teamsOf(userId: string): Promise<string[]> {
  const { rows } = await testPool().query<{ team_id: string }>('SELECT team_id FROM team_memberships WHERE user_id = $1', [userId]);
  return rows.map((r) => r.team_id).sort();
}

describe('AD2 create and list teams', () => {
  it('AD2: the owner creates a root team: 201 {team}', async () => {
    const s = await setup();
    const res = await call('POST', s.base, s.owner, { name: '  Vancouver  ' });
    expect(res.statusCode).toBe(201);
    expect(Object.keys(res.json())).toEqual(['team']);
    expect(res.json().team).toEqual({
      id: expect.any(String), org_id: s.orgId, name: 'Vancouver', parent_team_id: null, created_at: expect.any(String),
    });
  });

  it('AD2: only owners create root teams; a lead creates children anywhere in their subtree', async () => {
    const s = await setup();
    for (const u of [s.lead, s.member, s.staff]) {
      expect((await call('POST', s.base, u, { name: 'Root' })).statusCode).toBe(403);
    }
    const child = await call('POST', s.base, s.lead, { name: 'Blues', parent_team_id: s.jazz });
    expect(child.statusCode).toBe(201);
    expect(child.json().team.parent_team_id).toBe(s.jazz);
    expect((await call('POST', s.base, s.lead, { name: 'X', parent_team_id: s.montreal })).statusCode).toBe(403);
    expect((await call('POST', s.base, s.member, { name: 'X', parent_team_id: s.music })).statusCode).toBe(403);
    expect((await call('POST', s.base, s.owner, { name: 'X', parent_team_id: s.montreal })).statusCode).toBe(201);
  });

  it('AD2: other-org parent or org is 404; non-members 404; 401 first', async () => {
    const s = await setup();
    const other = await setup();
    expect((await call('POST', s.base, s.owner, { name: 'X', parent_team_id: other.toronto })).statusCode).toBe(404);
    expect((await call('POST', s.base, s.owner, { name: 'X', parent_team_id: newId() })).statusCode).toBe(404);
    expect((await call('POST', s.base, s.outsider, '{bad')).statusCode).toBe(404);
    expect((await call('POST', s.base, undefined, '{bad')).statusCode).toBe(401);
    expect((await call('GET', other.base, s.owner)).statusCode).toBe(404);
  });

  it('AD2: bad names, wrong types and unknown fields are 400; staff with no rights get 403 first', async () => {
    const s = await setup();
    for (const body of [{}, { name: '' }, { name: '  ' }, { name: 'x'.repeat(201) }, { name: 5 },
      { name: 'A', parent_team_id: 5 }, { name: 'A', org_id: s.orgId }, '{bad']) {
      expect((await call('POST', s.base, s.owner, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await call('POST', s.base, s.staff, '{bad')).statusCode).toBe(403);
  });

  it('AD2: any member lists every team of the org, oldest first, paginated', async () => {
    const s = await setup();
    const p1 = await call('GET', `${s.base}?limit=3`, s.staff);
    expect(p1.statusCode).toBe(200);
    expect(p1.json().items.map((t: { name: string }) => t.name)).toEqual(['Toronto', 'Music', 'Jazz']);
    const p2 = (await call('GET', `${s.base}?limit=3&cursor=${p1.json().next_cursor}`, s.member)).json();
    expect(p2.items.map((t: { name: string }) => t.name)).toEqual(['Sports', 'Montreal']);
    expect(p2.next_cursor).toBeNull();
  });
});

describe('AD2/AD4 update and delete teams', () => {
  it('AD2: owner renames and moves; leads and staff get 403', async () => {
    const s = await setup();
    const res = await call('PATCH', `${s.base}/${s.sports}`, s.owner, { name: 'Sport', parent_team_id: s.montreal });
    expect(res.statusCode).toBe(200);
    expect(res.json().team).toMatchObject({ id: s.sports, name: 'Sport', parent_team_id: s.montreal });
    const root = await call('PATCH', `${s.base}/${s.sports}`, s.owner, { parent_team_id: null });
    expect(root.json().team.parent_team_id).toBeNull();
    for (const u of [s.lead, s.staff]) {
      expect((await call('PATCH', `${s.base}/${s.music}`, u, { name: 'x' })).statusCode).toBe(403);
      expect((await call('DELETE', `${s.base}/${s.jazz}`, u)).statusCode).toBe(403);
    }
    expect((await call('PATCH', `${s.base}/${s.music}`, s.owner, { color: 'red' })).statusCode).toBe(400);
  });

  it('AD4: a parent that is the team itself or a descendant is 400 team_cycle', async () => {
    const s = await setup();
    for (const parent of [s.toronto, s.music, s.jazz]) {
      const res = await call('PATCH', `${s.base}/${s.toronto}`, s.owner, { parent_team_id: parent });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('team_cycle');
    }
  });

  it('AD4: depth 6 is team_too_deep, on create and when moving a subtree', async () => {
    const s = await setup();
    const l3 = s.jazz;
    const l4 = await seedTeam(s.orgId, 'L4', l3);
    const l5 = await seedTeam(s.orgId, 'L5', l4);
    const deep = await call('POST', s.base, s.owner, { name: 'L6', parent_team_id: l5 });
    expect(deep.statusCode).toBe(400);
    expect(deep.json().error.code).toBe('team_too_deep');
    // Montreal > M2 has height 2; under L4 (level 4) its leaf would be level 6.
    await seedTeam(s.orgId, 'M2', s.montreal);
    const move = await call('PATCH', `${s.base}/${s.montreal}`, s.owner, { parent_team_id: l4 });
    expect(move.json().error.code).toBe('team_too_deep');
    expect((await call('PATCH', `${s.base}/${s.montreal}`, s.owner, { parent_team_id: l3 })).statusCode).toBe(200);
  });

  it('AD4: team_cycle is checked before team_too_deep', async () => {
    const s = await setup();
    const l4 = await seedTeam(s.orgId, 'L4', s.jazz);
    await seedTeam(s.orgId, 'L5', l4);
    const res = await call('PATCH', `${s.base}/${s.toronto}`, s.owner, { parent_team_id: l4 });
    expect(res.json().error.code).toBe('team_cycle');
  });

  it('AD4: deleting a team with children or events (any status) is 409 team_not_empty', async () => {
    const s = await setup();
    const withChild = await call('DELETE', `${s.base}/${s.music}`, s.owner);
    expect(withChild.statusCode).toBe(409);
    expect(withChild.json().error.code).toBe('team_not_empty');
    await seedEvent(s.orgId, s.sports, 'cancelled');
    expect((await call('DELETE', `${s.base}/${s.sports}`, s.owner)).json().error.code).toBe('team_not_empty');
    await joinTeam(s.jazz, s.staff.id);
    const ok = await call('DELETE', `${s.base}/${s.jazz}`, s.owner);
    expect(ok.statusCode).toBe(204);
    expect(await teamsOf(s.staff.id)).toEqual([]);
    expect((await call('DELETE', `${s.base}/${s.jazz}`, s.owner)).statusCode).toBe(404);
  });

  it('AD5: two concurrent team moves cannot create a cycle', async () => {
    for (let i = 0; i < 8; i++) {
      await resetDb();
      const s = await setup();
      const [a, b] = await Promise.all([
        call('PATCH', `${s.base}/${s.toronto}`, s.owner, { parent_team_id: s.montreal }),
        call('PATCH', `${s.base}/${s.montreal}`, s.owner, { parent_team_id: s.jazz }),
      ]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
      const { rows } = await testPool().query(
        `WITH RECURSIVE up(id, parent, depth) AS (
           SELECT id, parent_team_id, 1 FROM teams
           UNION ALL SELECT up.id, t.parent_team_id, up.depth + 1 FROM up JOIN teams t ON t.id = up.parent
            WHERE up.depth < 20)
         SELECT max(depth)::int AS d FROM up`,
      );
      expect(rows[0].d).toBeLessThanOrEqual(5);
    }
  });
});

describe('AD3 team members', () => {
  it('AD3: the owner adds an org member: 201 {team_id, user, role}; the list shows {user, role}', async () => {
    const s = await setup();
    const res = await call('POST', members(s.base, s.sports), s.owner, { user_id: s.staff.id, role: 'lead' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      team_id: s.sports,
      user: { id: s.staff.id, email: s.staff.email, name: 'Test User', created_at: expect.any(String) },
      role: 'lead',
    });
    const list = (await call('GET', members(s.base, s.sports), s.member)).json();
    expect(list.items).toEqual([{ user: expect.objectContaining({ id: s.staff.id }), role: 'lead' }]);
  });

  it('AD3: a target who is not an org member is 404, even for callers without rights (404 before 403)', async () => {
    const s = await setup();
    for (const u of [s.owner, s.staff]) {
      expect((await call('POST', members(s.base, s.music), u, { user_id: s.outsider.id, role: 'member' })).statusCode).toBe(404);
      expect((await call('POST', members(s.base, s.music), u, { user_id: newId(), role: 'member' })).statusCode).toBe(404);
    }
    expect((await call('POST', members(s.base, s.music), s.staff, { user_id: s.lead.id, role: 'member' })).statusCode).toBe(403);
  });

  it('AD3: already in the team is 409 already_member whatever the role; bad role 400', async () => {
    const s = await setup();
    for (const role of ['member', 'lead']) {
      const res = await call('POST', members(s.base, s.music), s.owner, { user_id: s.member.id, role });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('already_member');
    }
    for (const body of [{ user_id: s.staff.id, role: 'owner' }, { user_id: s.staff.id }, { role: 'member' },
      { user_id: s.staff.id, role: 'member', x: 1 }]) {
      expect((await call('POST', members(s.base, s.music), s.owner, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('AD3: a lead adds users already in their subtree, but never to a first team (403)', async () => {
    const s = await setup();
    const ok = await call('POST', members(s.base, s.sports), s.lead, { user_id: s.member.id, role: 'lead' });
    expect(ok.statusCode).toBe(201);
    const first = await call('POST', members(s.base, s.sports), s.lead, { user_id: s.staff.id, role: 'member' });
    expect(first.statusCode).toBe(403);
    await joinTeam(s.montreal, s.staff.id);
    expect((await call('POST', members(s.base, s.sports), s.lead, { user_id: s.staff.id, role: 'member' })).statusCode).toBe(403);
    expect((await call('POST', members(s.base, s.montreal), s.lead, { user_id: s.member.id, role: 'member' })).statusCode).toBe(403);
    expect((await call('POST', members(s.base, s.music), s.member, { user_id: s.lead.id, role: 'member' })).statusCode).toBe(403);
  });

  it('AD3: a lead cannot remove anyone (themselves included) from their last team; the owner can', async () => {
    const s = await setup();
    const last = await call('DELETE', `${members(s.base, s.music)}/${s.member.id}`, s.lead);
    expect(last.statusCode).toBe(403);
    expect((await call('DELETE', `${members(s.base, s.toronto)}/${s.lead.id}`, s.lead)).statusCode).toBe(403);
    await joinTeam(s.sports, s.member.id);
    expect((await call('DELETE', `${members(s.base, s.music)}/${s.member.id}`, s.lead)).statusCode).toBe(204);
    expect(await teamsOf(s.member.id)).toEqual([s.sports]);
    expect((await call('DELETE', `${members(s.base, s.sports)}/${s.member.id}`, s.owner)).statusCode).toBe(204);
    expect(await teamsOf(s.member.id)).toEqual([]);
  });

  it('AD3: removing someone not in the team is 404; staff without rights 403; other org 404', async () => {
    const s = await setup();
    const other = await setup();
    expect((await call('DELETE', `${members(s.base, s.sports)}/${s.member.id}`, s.owner)).statusCode).toBe(404);
    expect((await call('DELETE', `${members(s.base, s.music)}/${s.member.id}`, s.staff)).statusCode).toBe(403);
    expect((await call('DELETE', `${members(s.base, other.music)}/${other.member.id}`, s.owner)).statusCode).toBe(404);
    expect((await call('GET', members(s.base, other.music), s.owner)).statusCode).toBe(404);
  });
});

describe('AD7 org removal', () => {
  it('AD7: removing a user from the org removes all their team memberships', async () => {
    const s = await setup();
    await joinTeam(s.sports, s.member.id, 'lead');
    expect((await call('DELETE', `/api/orgs/${s.orgId}/members/${s.member.id}`, s.owner)).statusCode).toBe(204);
    expect(await teamsOf(s.member.id)).toEqual([]);
  });
});

export type { TestUser };
