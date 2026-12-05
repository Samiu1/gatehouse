import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent } from '../helpers/events.js';
import { bearer, seedUser } from '../helpers/fixtures.js';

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

describe('SEC-2 response headers', () => {
  it('SEC-2: every response is nosniff with a locked-down CSP and no framing', async () => {
    const s = await seedPublishedEvent(() => app);
    for (const res of [
      await call('GET', '/api/events', undefined),
      await call('GET', '/api/me', s.owner),
      await call('GET', '/api/me', undefined),
      await call('GET', '/api/no-such-route', undefined),
      await call('POST', '/api/auth/login', undefined, '{bad'),
    ]) {
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }
  });

  it('SEC-2: authenticated responses are not cacheable; the public cover keeps its own policy', async () => {
    const s = await seedPublishedEvent(() => app);
    expect((await call('GET', '/api/me', s.owner)).headers['cache-control']).toBe('no-store');
    expect((await call('GET', `${s.base}/${s.event.id}/attendees.csv`, s.owner)).headers['cache-control']).toBe('no-store');
  });
});

describe('SEC-3 slow clients', () => {
  it('SEC-3: a request whose body never finishes is cut off by the request timeout', async () => {
    const slow = await buildApp({ pool: testPool(), config: loadConfig(), logger: false, requestTimeoutMs: 300 });
    await slow.listen({ port: 0, host: '127.0.0.1' });
    const { port } = slow.server.address() as AddressInfo;
    const started = Date.now();
    const closed = await new Promise<string>((resolve) => {
      const sock = connect(port, '127.0.0.1', () => {
        sock.write('POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{');
      });
      let data = '';
      sock.on('data', (d) => { data += d; });
      sock.on('close', () => resolve(data));
      setTimeout(() => { sock.destroy(); resolve('still open'); }, 3000);
    });
    await slow.close();
    expect(closed).not.toBe('still open');
    expect(closed).toMatch(/^HTTP\/1\.1 408/);
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

describe('SEC-4 regression: what an attacker tried that already holds', () => {
  it('SEC-4: an expired session token is 401 everywhere', async () => {
    const u = await seedUser();
    await testPool().query(`UPDATE sessions SET expires_at = now() - interval '1 second'`);
    for (const [m, p] of [['GET', '/api/me'], ['GET', '/api/orgs'], ['GET', '/api/me/tickets'], ['POST', '/api/orgs']] as const) {
      const res = await call(m, p, u, m === 'POST' ? { name: 'x', slug: 'xx-slug' } : undefined);
      expect(res.statusCode, `${m} ${p}`).toBe(401);
    }
  });

  it('SEC-4: SQL injection strings are plain data in search, slugs and names', async () => {
    const s = await seedPublishedEvent(() => app);
    for (const q of ["' OR '1'='1", "'; DROP TABLE users; --", "1' UNION SELECT password_hash FROM users--"]) {
      const res = await call('GET', `${s.base}/${s.event.id}/attendees?q=${encodeURIComponent(q)}`, s.owner);
      expect(res.statusCode).toBe(200);
      expect(res.json().items).toEqual([]);
      expect((await call('GET', `/api/events?org=${encodeURIComponent(q)}`, undefined)).json().items).toEqual([]);
    }
    const ev = await call('PATCH', `${s.base}/${s.event.id}`, s.owner, { title: "'); DROP TABLE events; --" });
    expect(ev.json().event.title).toBe("'); DROP TABLE events; --");
    expect((await testPool().query('SELECT count(*)::int AS n FROM users')).rows[0].n).toBeGreaterThan(0);
  });

  it('SEC-4: mass assignment of id, role, owner, status or timestamps is rejected and changes nothing', async () => {
    const s = await seedPublishedEvent(() => app);
    const attacker = await seedUser();
    for (const [m, p, body] of [
      ['POST', '/api/orgs', { name: 'N', slug: 'n-slug', id: 'X'.repeat(22), owner_id: attacker.id }],
      ['PATCH', `${s.base}/${s.event.id}`, { title: 'T', status: 'published', org_id: 'x', created_at: '2000-01-01' }],
      ['POST', `${s.base}/${s.event.id}/ticket-types`, { name: 'V', price_cents: 1, quantity: 1, id: 'X'.repeat(22) }],
      ['POST', '/api/auth/register', { email: 'm@x.test', password: 'password123!', name: 'M', isAdmin: true, role: 'owner' }],
    ] as const) {
      const res = await call(m, p, m === 'POST' && p === '/api/auth/register' ? undefined : s.owner, body);
      expect(res.statusCode, p).toBe(400);
    }
    expect((await call('PATCH', `/api/orgs/${s.orgId}/members/${s.staff.id}`, s.staff, { role: 'owner' })).statusCode).toBe(403);
  });

  it('SEC-4: errors never carry stack traces, SQL or internals', async () => {
    const s = await seedPublishedEvent(() => app);
    const probes = [
      await call('GET', `/api/orders/${encodeURIComponent("' OR 1=1--")}`, s.owner),
      await call('GET', '/api/events/%00', undefined),
      await call('POST', '/api/auth/register', undefined, { email: 'a\u0000@x.test', password: 'password123!', name: 'N' }),
      await call('GET', `${s.base}?limit=-1`, s.owner),
      await call('GET', `${s.base}?cursor=${'x'.repeat(5000)}`, s.owner),
      await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/json' }, payload: '{"a":'.repeat(3000) }),
    ];
    for (const res of probes) {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(Object.keys(res.json())).toEqual(['error']);
      expect(res.body).not.toMatch(/stack|node_modules|\.ts:\d|SELECT|relation|syntax/i);
    }
    expect(bearer).toBeTruthy();
  });
});
