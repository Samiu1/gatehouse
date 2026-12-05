import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { requireUser } from '../../src/http/auth.js';
import { loadMembership, requireRole } from '../../src/http/guards.js';
import { assertKnownFields, readBody } from '../../src/http/validate.js';
import { AppError } from '../../src/http/errors.js';
import { newId } from '../../src/ids.js';
import { closeTestPool, makeApp, resetDb } from '../helpers/app.js';
import { bearer, seedOrg, seedUser, type TestUser } from '../helpers/fixtures.js';

let app: FastifyInstance;
const json = { 'content-type': 'application/json' };

beforeAll(async () => {
  app = await makeApp({
    setup: (a) => {
      a.get('/api/__whoami', async (req) => ({ id: requireUser(req).id }));
      a.get('/api/__public', async () => ({ ok: true }));
      // Models a real owner-only org route: 401 -> 404 -> 403 -> 400 -> 409.
      a.post<{ Params: { orgId: string } }>('/api/__orgs/:orgId/owner-only', async (req) => {
        const user = requireUser(req);
        const m = await loadMembership(a.pool, req.params.orgId, user.id);
        requireRole(m, ['owner']);
        const body = readBody(req);
        assertKnownFields(body, ['conflict']);
        if (body.conflict === true) throw new AppError('slug_taken', 'Slug taken');
        return { org_id: m.orgId, role: m.role };
      });
    },
  });
});

beforeEach(resetDb);

afterAll(async () => {
  await app.close();
  await closeTestPool();
});

describe('A9/C10 bearer auth', () => {
  it('C10: valid bearer reaches the handler', async () => {
    const u = await seedUser();
    const res = await app.inject({ method: 'GET', url: '/api/__whoami', headers: bearer(u) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: u.id });
  });

  it('C10: missing, malformed, unknown, expired or revoked bearer is 401 unauthenticated', async () => {
    const expired = await seedUser(undefined, { expiresInSec: -1 });
    const revoked = await seedUser(undefined, { revoked: true });
    const headers = [
      {},
      { authorization: 'Basic abc' },
      { authorization: 'Bearer' },
      { authorization: 'Bearer ' },
      { authorization: 'bearer x y' },
      { authorization: 'Bearer not-a-real-token' },
      { authorization: `Bearer ${'a'.repeat(5000)}` },
      bearer(expired),
      bearer(revoked),
    ];
    for (const h of headers) {
      const res = await app.inject({ method: 'GET', url: '/api/__whoami', headers: h });
      expect(res.statusCode, JSON.stringify(h).slice(0, 60)).toBe(401);
      expect(res.json().error.code).toBe('unauthenticated');
    }
  });

  it('C10: a bad token on a public route is ignored', async () => {
    const res = await app.inject({
      method: 'GET', url: '/api/__public', headers: { authorization: 'Bearer junk' },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('C10/C11 precedence on an owner-only org route', () => {
  let owner: TestUser;
  let staff: TestUser;
  let outsider: TestUser;
  let orgId: string;
  const url = (id: string) => `/api/__orgs/${id}/owner-only`;
  const badBody = { headers: json, payload: '{bad json' };

  beforeEach(async () => {
    owner = await seedUser();
    staff = await seedUser();
    outsider = await seedUser();
    orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
  });

  it('C10: no auth + bad body -> 401', async () => {
    const res = await app.inject({ method: 'POST', url: url(orgId), ...badBody });
    expect(res.statusCode).toBe(401);
  });

  it('C10/C11: non-member + bad body -> 404', async () => {
    const res = await app.inject({
      method: 'POST', url: url(orgId), headers: { ...json, ...bearer(outsider) }, payload: '{bad',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
  });

  it('C10: staff on owner route + bad body -> 403', async () => {
    const res = await app.inject({
      method: 'POST', url: url(orgId), headers: { ...json, ...bearer(staff) }, payload: '{bad',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('forbidden');
  });

  it('C10: owner + bad body -> 400; owner + unknown field -> 400', async () => {
    const h = { ...json, ...bearer(owner) };
    expect((await app.inject({ method: 'POST', url: url(orgId), headers: h, payload: '{bad' })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'POST', url: url(orgId), headers: h, payload: '{"x":1}' })).statusCode,
    ).toBe(400);
  });

  it('C10: owner + valid body + state conflict -> 409', async () => {
    const res = await app.inject({
      method: 'POST', url: url(orgId), headers: { ...json, ...bearer(owner) }, payload: '{"conflict":true}',
    });
    expect(res.statusCode).toBe(409);
  });

  it('C10: owner + valid body -> 200', async () => {
    const res = await app.inject({ method: 'POST', url: url(orgId), headers: bearer(owner) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ org_id: orgId, role: 'owner' });
  });

  it('C8/C11: unknown or malformed org id -> 404', async () => {
    for (const id of [newId(), 'nope', "x'--", 'a'.repeat(300)]) {
      const res = await app.inject({ method: 'POST', url: url(id), headers: bearer(owner) });
      expect(res.statusCode, id).toBe(404);
    }
  });

  it('C11: owner of org A using org B id -> 404, never 403', async () => {
    const otherOwner = await seedUser();
    const orgB = await seedOrg([{ user: otherOwner, role: 'owner' }]);
    const res = await app.inject({ method: 'POST', url: url(orgB), headers: bearer(owner) });
    expect(res.statusCode).toBe(404);
  });
});
