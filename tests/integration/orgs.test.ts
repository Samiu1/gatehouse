import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { addMember } from '../../src/services/orgs.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { bearer, seedOrg, seedUser, type TestUser } from '../helpers/fixtures.js';

let app: FastifyInstance;
const json = { 'content-type': 'application/json' };

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
function call(method: Method, url: string, u?: TestUser, body?: unknown) {
  return app.inject({
    method,
    url,
    headers: { ...(u ? bearer(u) : {}), ...(body !== undefined ? json : {}) },
    ...(body !== undefined ? { payload: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

const createOrg = (u: TestUser, name = 'Acme Events', slug = 'acme-events') =>
  call('POST', '/api/orgs', u, { name, slug });
const members = (orgId: string) => `/api/orgs/${orgId}/members`;

async function ownerCount(orgId: string): Promise<number> {
  const { rows } = await testPool().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM memberships WHERE org_id = $1 AND role = 'owner'`,
    [orgId],
  );
  return rows[0]?.n ?? 0;
}

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

describe('M1 create org', () => {
  it('M1: returns 201 {org} and the creator becomes owner', async () => {
    const u = await seedUser();
    const res = await createOrg(u, '  Acme Events  ');
    expect(res.statusCode).toBe(201);
    const { org } = res.json();
    expect(Object.keys(res.json())).toEqual(['org']);
    expect(Object.keys(org).sort()).toEqual(['created_at', 'id', 'name', 'slug']);
    expect(org).toMatchObject({ name: 'Acme Events', slug: 'acme-events' });
    expect(org.created_at).toMatch(/Z$/);
    const list = await call('GET', members(org.id), u);
    expect(list.json().items).toEqual([
      { user: { id: u.id, email: u.email, name: 'Test User', created_at: expect.any(String) }, role: 'owner' },
    ]);
  });

  it('M1: 401 without a token, even with a bad body', async () => {
    const res = await call('POST', '/api/orgs', undefined, '{bad');
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
  });

  it('M1: missing or wrong-typed fields and unknown fields are 400', async () => {
    const u = await seedUser();
    for (const body of [{}, { name: 'A' }, { slug: 'abc' }, { name: 5, slug: 'abc' }, { name: 'A', slug: 7 },
      { name: 'A', slug: 'abc', role: 'owner' }, [], '{bad']) {
      const res = await call('POST', '/api/orgs', u, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });
});

describe('M2 slug and name rules', () => {
  it('M2: slug must be lowercase letters, digits, hyphens, 3 to 40 chars', async () => {
    const u = await seedUser();
    for (const slug of ['Acme', 'ab', 'a'.repeat(41), 'acme events', 'acme_events', 'acmé', '', ' acme ']) {
      const res = await createOrg(u, 'Acme', slug);
      expect(res.statusCode, slug).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    for (const slug of ['abc', 'a'.repeat(40), '1-2-3', '---']) {
      expect((await createOrg(u, 'Acme', slug)).statusCode, slug).toBe(201);
    }
  });

  it('M2: name is 1 to 200 characters after trimming', async () => {
    const u = await seedUser();
    expect((await createOrg(u, '', 'abc')).statusCode).toBe(400);
    expect((await createOrg(u, '   ', 'abc')).statusCode).toBe(400);
    expect((await createOrg(u, 'x'.repeat(201), 'abc')).statusCode).toBe(400);
    expect((await createOrg(u, 'x'.repeat(200), 'abc')).statusCode).toBe(201);
  });

  it('M2: duplicate slug is 409 slug_taken, across users', async () => {
    const a = await seedUser();
    const b = await seedUser();
    expect((await createOrg(a)).statusCode).toBe(201);
    const res = await createOrg(b, 'Other');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('slug_taken');
  });

  it('M2: concurrent creates with one slug give exactly one 201', async () => {
    const u = await seedUser();
    const results = await Promise.all(Array.from({ length: 10 }, () => createOrg(u)));
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, ...Array(9).fill(409)]);
    const { rows } = await testPool().query('SELECT count(*)::int AS n FROM memberships');
    expect(rows[0].n).toBe(1);
  });
});

describe('M3 list my orgs', () => {
  it('M3: lists only orgs the caller belongs to, oldest first, with role', async () => {
    const a = await seedUser();
    const b = await seedUser();
    const first = (await createOrg(a, 'One', 'one-org')).json().org;
    await createOrg(b, 'Not mine', 'not-mine');
    const theirs = (await createOrg(b, 'Two', 'two-org')).json().org;
    await call('POST', members(theirs.id), b, { email: a.email, role: 'staff' });
    const res = await call('GET', '/api/orgs', a);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      items: [
        { ...first, role: 'owner' },
        { ...theirs, role: 'staff' },
      ],
      next_cursor: null,
    });
  });

  it('M3: orgs come back oldest first by org creation, not by join time', async () => {
    const a = await seedUser();
    const b = await seedUser();
    const older = (await createOrg(b, 'Older', 'older-org')).json().org;
    const newer = (await createOrg(a, 'Newer', 'newer-org')).json().org;
    await call('POST', members(older.id), b, { email: a.email, role: 'staff' });
    const slugs = (await call('GET', '/api/orgs', a)).json().items.map((o: { slug: string }) => o.slug);
    expect(slugs).toEqual(['older-org', 'newer-org']);
    const p1 = (await call('GET', '/api/orgs?limit=1', a)).json();
    const p2 = (await call('GET', `/api/orgs?limit=1&cursor=${p1.next_cursor}`, a)).json();
    expect([p1.items[0].slug, p2.items[0].slug]).toEqual(['older-org', 'newer-org']);
  });

  it('M3: a cursor issued to another user is 400', async () => {
    const a = await seedUser();
    const b = await seedUser();
    for (const s of ['org-a', 'org-b']) await createOrg(a, s, s);
    const p1 = (await call('GET', '/api/orgs?limit=1', a)).json();
    expect((await call('GET', `/api/orgs?cursor=${p1.next_cursor}`, b)).statusCode).toBe(400);
  });

  it('M3: empty list for a user with no orgs', async () => {
    const u = await seedUser();
    const res = await call('GET', '/api/orgs', u);
    expect(res.json()).toEqual({ items: [], next_cursor: null });
  });

  it('M3: paginates with limit and cursor', async () => {
    const u = await seedUser();
    for (const s of ['org-a', 'org-b', 'org-c']) await createOrg(u, s, s);
    const p1 = (await call('GET', '/api/orgs?limit=2', u)).json();
    expect(p1.items.map((o: { slug: string }) => o.slug)).toEqual(['org-a', 'org-b']);
    expect(p1.next_cursor).toEqual(expect.any(String));
    const p2 = (await call('GET', `/api/orgs?limit=2&cursor=${p1.next_cursor}`, u)).json();
    expect(p2).toMatchObject({ items: [{ slug: 'org-c' }], next_cursor: null });
  });

  it('M3: bad limit or forged cursor is 400; 401 without a token', async () => {
    const u = await seedUser();
    expect((await call('GET', '/api/orgs?limit=0', u)).statusCode).toBe(400);
    expect((await call('GET', '/api/orgs?cursor=abc.def', u)).statusCode).toBe(400);
    expect((await call('GET', '/api/orgs')).statusCode).toBe(401);
  });
});

describe('M4 get org', () => {
  it('M4: members (owner or staff) get 200 {org}', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    for (const u of [owner, staff]) {
      const res = await call('GET', `/api/orgs/${orgId}`, u);
      expect(res.statusCode).toBe(200);
      expect(Object.keys(res.json().org).sort()).toEqual(['created_at', 'id', 'name', 'slug']);
      expect(res.json().org.id).toBe(orgId);
    }
  });

  it('M4/M10: non-member, unknown and malformed ids are all 404', async () => {
    const owner = await seedUser();
    const outsider = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }]);
    for (const [u, id] of [[outsider, orgId], [owner, newId()], [owner, 'nope'], [owner, '%27']] as const) {
      const res = await call('GET', `/api/orgs/${id}`, u);
      expect(res.statusCode, id).toBe(404);
      expect(res.json().error.code).toBe('not_found');
    }
    expect((await call('GET', `/api/orgs/${orgId}`)).statusCode).toBe(401);
  });
});

describe('M5 list members', () => {
  it('M5: members see {user, role} oldest first; no hashes or tokens', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    const res = await call('GET', members(orgId), staff);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.next_cursor).toBeNull();
    expect(body.items.map((m: { user: { id: string }; role: string }) => [m.user.id, m.role])).toEqual([
      [owner.id, 'owner'],
      [staff.id, 'staff'],
    ]);
    for (const m of body.items) {
      expect(Object.keys(m).sort()).toEqual(['role', 'user']);
      expect(Object.keys(m.user).sort()).toEqual(['created_at', 'email', 'id', 'name']);
    }
    expect(res.body).not.toMatch(/password|token/);
  });

  it('M5: paginates, and a cursor from another org is 400', async () => {
    const owner = await seedUser();
    const others = [await seedUser(), await seedUser()];
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, ...others.map((user) => ({ user, role: 'staff' as const }))]);
    const otherOrg = await seedOrg([{ user: owner, role: 'owner' }, { user: others[0] as TestUser, role: 'staff' }]);
    const p1 = (await call('GET', `${members(orgId)}?limit=2`, owner)).json();
    expect(p1.items).toHaveLength(2);
    const p2 = (await call('GET', `${members(orgId)}?limit=2&cursor=${p1.next_cursor}`, owner)).json();
    expect(p2.items.map((m: { user: { id: string } }) => m.user.id)).toEqual([others[1]?.id]);
    expect(p2.next_cursor).toBeNull();
    const cross = await call('GET', `${members(otherOrg)}?limit=2&cursor=${p1.next_cursor}`, owner);
    expect(cross.statusCode).toBe(400);
  });

  it('M5/M10: non-member is 404 even with a bad limit', async () => {
    const owner = await seedUser();
    const outsider = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }]);
    expect((await call('GET', `${members(orgId)}?limit=0`, outsider)).statusCode).toBe(404);
    expect((await call('GET', `${members(orgId)}?limit=0`, owner)).statusCode).toBe(400);
  });
});

describe('M6 add member', () => {
  it('M6: owner adds an existing user by email (case-insensitive) -> 201 {user, role}', async () => {
    const owner = await seedUser();
    const target = await seedUser('Bob@Example.com');
    const orgId = await seedOrg([{ user: owner, role: 'owner' }]);
    const res = await call('POST', members(orgId), owner, { email: ' bob@EXAMPLE.com ', role: 'staff' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({
      user: { id: target.id, email: 'Bob@Example.com', name: 'Test User', created_at: expect.any(String) },
      role: 'staff',
    });
    const second = await seedUser();
    const asOwner = await call('POST', members(orgId), owner, { email: second.email, role: 'owner' });
    expect(asOwner.json().role).toBe('owner');
  });

  it('M6/D38: a caller demoted before the insert cannot add members (re-checked under the org lock)', async () => {
    const owner = await seedUser();
    const demoted = await seedUser();
    const target = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: demoted, role: 'staff' }]);
    await expect(addMember(testPool(), orgId, demoted.id, target.email, 'owner')).rejects.toMatchObject({
      code: 'forbidden',
    });
    const { rows } = await testPool().query('SELECT 1 FROM memberships WHERE user_id = $1', [target.id]);
    expect(rows).toHaveLength(0);
  });

  it('M6: unknown email is 404', async () => {
    const owner = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }]);
    const res = await call('POST', members(orgId), owner, { email: 'nobody@example.com', role: 'staff' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
  });

  it('M6: existing member is 409 already_member whatever the role', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    for (const [email, role] of [[staff.email, 'staff'], [staff.email, 'owner'], [owner.email, 'staff']]) {
      const res = await call('POST', members(orgId), owner, { email, role });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('already_member');
    }
  });

  it('M6: concurrent adds of one user give one 201 and the rest 409', async () => {
    const owner = await seedUser();
    const target = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }]);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => call('POST', members(orgId), owner, { email: target.email, role: 'staff' })),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, ...Array(7).fill(409)]);
  });

  it('M6: bad role, bad email, missing or unknown fields are 400', async () => {
    const owner = await seedUser();
    const target = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }]);
    for (const body of [{ email: target.email }, { email: target.email, role: 'admin' },
      { email: target.email, role: 'OWNER' }, { email: target.email, role: 1 }, { role: 'staff' },
      { email: 'not-an-email', role: 'staff' }, { email: target.email, role: 'staff', name: 'x' }, '{bad']) {
      const res = await call('POST', members(orgId), owner, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });

  it('M6/M10: staff get 403 and non-members 404, before body validation', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const outsider = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    const staffRes = await call('POST', members(orgId), staff, '{bad');
    expect(staffRes.statusCode).toBe(403);
    expect(staffRes.json().error.code).toBe('forbidden');
    expect((await call('POST', members(orgId), outsider, '{bad')).statusCode).toBe(404);
    expect((await call('POST', members(orgId), undefined, '{bad')).statusCode).toBe(401);
  });
});

describe('M7 change role', () => {
  it('M7: owner changes a role -> 200 {user, role}', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    const res = await call('PATCH', `${members(orgId)}/${staff.id}`, owner, { role: 'owner' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ user: { id: staff.id, email: staff.email }, role: 'owner' });
    const same = await call('PATCH', `${members(orgId)}/${staff.id}`, owner, { role: 'owner' });
    expect(same.statusCode).toBe(200);
  });

  it('M7: target not a member (or unknown or malformed id) is 404', async () => {
    const owner = await seedUser();
    const outsider = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }]);
    for (const id of [outsider.id, newId(), 'bad']) {
      const res = await call('PATCH', `${members(orgId)}/${id}`, owner, { role: 'staff' });
      expect(res.statusCode, id).toBe(404);
    }
  });

  it('M7: bad role or unknown fields are 400', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    for (const body of [{}, { role: 'admin' }, { role: null }, { role: 'staff', email: 'x@y.z' }, '{bad']) {
      const res = await call('PATCH', `${members(orgId)}/${staff.id}`, owner, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('M7/M10: precedence is 404 (caller), 404 (target), 403, 400', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const outsider = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    const url = (id: string) => `${members(orgId)}/${id}`;
    expect((await call('PATCH', url(owner.id), outsider, '{bad')).statusCode).toBe(404);
    expect((await call('PATCH', url(outsider.id), staff, '{bad')).statusCode).toBe(404);
    expect((await call('PATCH', url(owner.id), staff, '{bad')).statusCode).toBe(403);
    expect((await call('PATCH', url(owner.id), owner, '{bad')).statusCode).toBe(400);
  });
});

describe('M8 remove member', () => {
  it('M8: owner removes a member -> 204, and they lose access', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    const res = await call('DELETE', `${members(orgId)}/${staff.id}`, owner);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect((await call('GET', `/api/orgs/${orgId}`, staff)).statusCode).toBe(404);
    expect((await call('DELETE', `${members(orgId)}/${staff.id}`, owner)).statusCode).toBe(404);
  });

  it('M8/M10: staff get 403, non-members 404, unknown target 404', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const outsider = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    expect((await call('DELETE', `${members(orgId)}/${owner.id}`, staff)).statusCode).toBe(403);
    expect((await call('DELETE', `${members(orgId)}/${staff.id}`, outsider)).statusCode).toBe(404);
    expect((await call('DELETE', `${members(orgId)}/${outsider.id}`, owner)).statusCode).toBe(404);
    expect((await call('DELETE', `${members(orgId)}/${staff.id}`)).statusCode).toBe(401);
  });

  it('M8: a body with unknown fields is 400', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    const res = await call('DELETE', `${members(orgId)}/${staff.id}`, owner, { force: true });
    expect(res.statusCode).toBe(400);
  });
});

describe('M9 last owner', () => {
  it('M9: the only owner cannot demote or remove themselves', async () => {
    const owner = await seedUser();
    const staff = await seedUser();
    const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
    const demote = await call('PATCH', `${members(orgId)}/${owner.id}`, owner, { role: 'staff' });
    expect(demote.statusCode).toBe(409);
    expect(demote.json().error.code).toBe('last_owner');
    const remove = await call('DELETE', `${members(orgId)}/${owner.id}`, owner);
    expect(remove.statusCode).toBe(409);
    expect(remove.json().error.code).toBe('last_owner');
    expect(await ownerCount(orgId)).toBe(1);
  });

  it('M9: an owner may step down while another owner remains (D12)', async () => {
    const a = await seedUser();
    const b = await seedUser();
    const orgId = await seedOrg([{ user: a, role: 'owner' }, { user: b, role: 'owner' }]);
    expect((await call('PATCH', `${members(orgId)}/${a.id}`, a, { role: 'staff' })).statusCode).toBe(200);
    expect((await call('DELETE', `${members(orgId)}/${b.id}`, b)).statusCode).toBe(409);
  });

  it('M9: two owners demoting each other at once -> one 200, one 409 last_owner', async () => {
    for (let i = 0; i < 5; i++) {
      const a = await seedUser();
      const b = await seedUser();
      const orgId = await seedOrg([{ user: a, role: 'owner' }, { user: b, role: 'owner' }]);
      const results = await Promise.all([
        call('PATCH', `${members(orgId)}/${b.id}`, a, { role: 'staff' }),
        call('PATCH', `${members(orgId)}/${a.id}`, b, { role: 'staff' }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.statusCode === 409)?.json().error.code).toBe('last_owner');
      expect(await ownerCount(orgId)).toBe(1);
    }
  });

  it('M9: two owners removing each other at once -> one 204, one 409 last_owner', async () => {
    for (let i = 0; i < 5; i++) {
      const a = await seedUser();
      const b = await seedUser();
      const orgId = await seedOrg([{ user: a, role: 'owner' }, { user: b, role: 'owner' }]);
      const results = await Promise.all([
        call('DELETE', `${members(orgId)}/${b.id}`, a),
        call('DELETE', `${members(orgId)}/${a.id}`, b),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([204, 409]);
      expect(await ownerCount(orgId)).toBe(1);
    }
  });
});

describe('M10 cross-tenant', () => {
  it('M10: an owner of org A gets 404 on every route of org B', async () => {
    const a = await seedUser();
    const b = await seedUser();
    await seedOrg([{ user: a, role: 'owner' }]);
    const orgB = await seedOrg([{ user: b, role: 'owner' }]);
    const reqs = [
      call('GET', `/api/orgs/${orgB}`, a),
      call('GET', members(orgB), a),
      call('POST', members(orgB), a, { email: a.email, role: 'owner' }),
      call('PATCH', `${members(orgB)}/${b.id}`, a, { role: 'staff' }),
      call('DELETE', `${members(orgB)}/${b.id}`, a),
    ];
    for (const res of await Promise.all(reqs)) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('not_found');
    }
    expect(await ownerCount(orgB)).toBe(1);
  });
});
