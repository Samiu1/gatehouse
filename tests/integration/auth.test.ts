import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';

let app: FastifyInstance;
const json = { 'content-type': 'application/json' };
const PASSWORD = 'correct-horse-battery';

function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return app.inject({
    method: 'POST', url, headers: { ...json, ...headers },
    payload: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function register(email = 'Ada@Example.com', password = PASSWORD, name = 'Ada') {
  return post('/api/auth/register', { email, password, name });
}

const login = (email: string, password: string) => post('/api/auth/login', { email, password });
const me = (token: string) =>
  app.inject({ method: 'GET', url: '/api/me', headers: { authorization: `Bearer ${token}` } });

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

describe('A1 register', () => {
  it('A1: returns 201 {user, token} and the token works', async () => {
    const res = await register();
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['token', 'user']);
    expect(Object.keys(body.user).sort()).toEqual(['created_at', 'email', 'id', 'name']);
    expect(body.user).toMatchObject({ email: 'Ada@Example.com', name: 'Ada' });
    expect(body.user.created_at).toMatch(/Z$/);
    expect((await me(body.token)).statusCode).toBe(200);
  });

  it('A1: missing fields, wrong types, unknown fields and bad JSON are 400', async () => {
    const bad: unknown[] = [
      {},
      { email: 'a@b.co', password: PASSWORD },
      { email: 'a@b.co', name: 'A' },
      { password: PASSWORD, name: 'A' },
      { email: 42, password: PASSWORD, name: 'A' },
      { email: 'a@b.co', password: 1234567890123, name: 'A' },
      { email: 'a@b.co', password: PASSWORD, name: ['A'] },
      { email: 'a@b.co', password: PASSWORD, name: 'A', role: 'admin' },
      { email: 'a@b.co', password: PASSWORD, name: '' },
      { email: 'a@b.co', password: PASSWORD, name: '   ' },
      { email: 'a@b.co', password: PASSWORD, name: 'x'.repeat(201) },
      '{not json',
      '[]',
    ];
    for (const body of bad) {
      const res = await post('/api/auth/register', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
  });

  it('A1: invalid email formats are 400', async () => {
    for (const email of ['', 'no-at-sign', 'a@', '@b.co', 'a b@c.co', `${'x'.repeat(250)}@b.co`]) {
      expect((await register(email)).statusCode, email).toBe(400);
    }
  });
});

describe('A2 passwords', () => {
  it('A2: 9 chars and 1,025 chars are 400; 10 and 1,024 are accepted', async () => {
    expect((await register('a@b.co', 'x'.repeat(9))).statusCode).toBe(400);
    expect((await register('b@b.co', 'x'.repeat(1025))).statusCode).toBe(400);
    expect((await register('c@b.co', 'x'.repeat(10))).statusCode).toBe(201);
    expect((await register('d@b.co', 'x'.repeat(1024))).statusCode).toBe(201);
    expect((await login('d@b.co', 'x'.repeat(1024))).statusCode).toBe(200);
  });

  it('A2: stored as a salted scrypt hash, never plaintext', async () => {
    await register('a@b.co');
    await register('b@b.co');
    const { rows } = await testPool().query('SELECT password_hash FROM users ORDER BY email');
    for (const r of rows) {
      expect(r.password_hash).toMatch(/^scrypt\$/);
      expect(r.password_hash).not.toContain(PASSWORD);
    }
    expect(rows[0].password_hash).not.toBe(rows[1].password_hash);
  });

  it('A2: long passwords are not truncated (differ only at char 75)', async () => {
    const p1 = 'a'.repeat(74) + 'X' + 'a'.repeat(5);
    const p2 = 'a'.repeat(74) + 'Y' + 'a'.repeat(5);
    await register('a@b.co', p1);
    expect((await login('a@b.co', p1)).statusCode).toBe(200);
    expect((await login('a@b.co', p2)).statusCode).toBe(401);
  });
});

describe('A3 unique email', () => {
  it('A3: duplicate email in any case is 409 email_taken', async () => {
    expect((await register('Ada@Example.com')).statusCode).toBe(201);
    const res = await register('ada@EXAMPLE.com');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('email_taken');
  });

  it('A3: concurrent duplicate registrations create exactly one user', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => register(i % 2 ? 'race@b.co' : 'RACE@b.co')),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 409, 409, 409, 409]);
    const { rows } = await testPool().query('SELECT count(*)::int AS n FROM users');
    expect(rows[0].n).toBe(1);
  });

  it('C10: invalid body beats duplicate email (400 before 409)', async () => {
    await register('a@b.co');
    expect((await register('a@b.co', 'short')).statusCode).toBe(400);
  });
});

describe('A4 login', () => {
  it('A4: returns 200 {user, token}, case-insensitive email, new token each time', async () => {
    const reg = (await register()).json();
    const res = await login('ADA@example.COM', PASSWORD);
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json()).sort()).toEqual(['token', 'user']);
    expect(res.json().user).toEqual(reg.user);
    expect(res.json().token).not.toBe(reg.token);
    expect((await me(res.json().token)).statusCode).toBe(200);
  });

  it('A4: wrong password and unknown email give the identical 401', async () => {
    await register();
    const wrong = await login('ada@example.com', 'wrong-password!!');
    const unknown = await login('nobody@example.com', PASSWORD);
    for (const res of [wrong, unknown]) {
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({
        error: { code: 'unauthenticated', message: 'Invalid email or password' },
      });
    }
  });

  it('A4: empty, over-long or implausible credentials are the same 401, not 400', async () => {
    await register('a@b.co');
    const cases: [string, string][] = [
      ['a@b.co', ''],
      ['a@b.co', 'x'.repeat(1025)],
      ['a@b.co', 'x'.repeat(200_000)],
      ['', PASSWORD],
      [`${'x'.repeat(300)}@b.co`, PASSWORD],
    ];
    for (const [email, password] of cases) {
      const res = await login(email, password);
      expect(res.statusCode, `${email.length}/${password.length}`).toBe(401);
      expect(res.json()).toEqual({
        error: { code: 'unauthenticated', message: 'Invalid email or password' },
      });
    }
  });

  it('A4: wrong types, missing fields and unknown fields are 400', async () => {
    for (const body of [{}, { email: 'a@b.co' }, { email: 1, password: 'x' }, { email: 'a@b.co', password: 'x', y: 1 }]) {
      expect((await post('/api/auth/login', body)).statusCode, JSON.stringify(body)).toBe(400);
    }
  });
});

describe('A5 login rate limit', () => {
  it('A5: attempts 1-11 wrong are 401, the 12th is 429 even with the right password', async () => {
    await register('a@b.co');
    for (let i = 1; i <= 11; i++) {
      expect((await login('a@b.co', 'wrong-password!!')).statusCode, `attempt ${i}`).toBe(401);
    }
    const res = await login('A@B.CO', PASSWORD);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('rate_limited');
  });

  it('A5: limit is per email; other emails are unaffected', async () => {
    await register('a@b.co');
    await register('c@d.co');
    for (let i = 0; i < 11; i++) await login('a@b.co', 'wrong-password!!');
    expect((await login('c@d.co', PASSWORD)).statusCode).toBe(200);
  });

  it('A5: successful logins do not count as failures', async () => {
    await register('a@b.co');
    for (let i = 0; i < 15; i++) expect((await login('a@b.co', PASSWORD)).statusCode).toBe(200);
  });

  it('A5: the limit lifts once the 60 s window passes', async () => {
    await register('a@b.co');
    for (let i = 0; i < 11; i++) await login('a@b.co', 'wrong-password!!');
    expect((await login('a@b.co', PASSWORD)).statusCode).toBe(429);
    await testPool().query(`UPDATE login_attempts SET created_at = now() - interval '61 seconds'`);
    expect((await login('a@b.co', PASSWORD)).statusCode).toBe(200);
  });

  it('A5: 20 concurrent correct logins all return 200 (successes never count)', async () => {
    await register('a@b.co');
    const res = await Promise.all(Array.from({ length: 20 }, () => login('a@b.co', PASSWORD)));
    expect(res.map((r) => r.statusCode)).toEqual(Array(20).fill(200));
  });

  it('A5: implausible credentials count as failures toward the limit', async () => {
    await register('a@b.co');
    for (let i = 0; i < 11; i++) expect((await login('a@b.co', '')).statusCode).toBe(401);
    expect((await login('a@b.co', PASSWORD)).statusCode).toBe(429);
  });

  it('A5: 20 concurrent wrong logins -> exactly 11 x 401 and 9 x 429', async () => {
    await register('a@b.co');
    const res = await Promise.all(
      Array.from({ length: 20 }, () => login('a@b.co', 'wrong-password!!')),
    );
    const codes = res.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401)).toHaveLength(11);
    expect(codes.filter((c) => c === 429)).toHaveLength(9);
  });
});

describe('A6 tokens and logout', () => {
  it('A6: token is 32 random bytes base64url, stored only as a SHA-256 hash', async () => {
    const { token } = (await register()).json();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { rows } = await testPool().query('SELECT token_hash, expires_at FROM sessions');
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].token_hash).not.toContain(token);
    const hours = (rows[0].expires_at.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
  });

  it('A6: logout is 204 and revokes only that token', async () => {
    const t1 = (await register()).json().token;
    const t2 = (await login('ada@example.com', PASSWORD)).json().token;
    const out = await app.inject({
      method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${t1}` },
    });
    expect(out.statusCode).toBe(204);
    expect(out.body).toBe('');
    expect((await me(t1)).statusCode).toBe(401);
    expect((await me(t2)).statusCode).toBe(200);
    const again = await app.inject({
      method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${t1}` },
    });
    expect(again.statusCode).toBe(401);
  });

  it('A6: logout accepts an empty JSON body; without auth it is 401 even with a bad body', async () => {
    const { token } = (await register()).json();
    const ok = await post('/api/auth/logout', '', { authorization: `Bearer ${token}` });
    expect(ok.statusCode).toBe(204);
    const noAuth = await post('/api/auth/logout', '{bad');
    expect(noAuth.statusCode).toBe(401);
  });

  it('A6: tokens past 24 h are rejected', async () => {
    const { token } = (await register()).json();
    await testPool().query(`UPDATE sessions SET expires_at = now() - interval '1 second'`);
    expect((await me(token)).statusCode).toBe(401);
  });
});

describe('A7/A8/A9 me', () => {
  it('A7: GET /api/me returns 200 {user}', async () => {
    const reg = (await register()).json();
    const res = await me(reg.token);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ user: reg.user });
  });

  it('A8: no response ever contains the password hash or token in user', async () => {
    const reg = await register();
    const lg = await login('ada@example.com', PASSWORD);
    const m = await me(reg.json().token);
    for (const res of [reg, lg, m]) {
      expect(res.body).not.toContain('scrypt$');
      expect(res.body).not.toContain('password');
      expect(res.json().user.token).toBeUndefined();
    }
  });

  it('A9: missing, malformed or unknown bearer on /me is 401 unauthenticated', async () => {
    for (const authorization of [undefined, 'Bearer', 'Token abc', `Bearer ${'x'.repeat(43)}`]) {
      const res = await app.inject({
        method: 'GET', url: '/api/me', headers: authorization ? { authorization } : {},
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('unauthenticated');
    }
  });
});

describe('C6 NUL characters', () => {
  it('C6: a NUL character in register or login input is a client error, never 500', async () => {
    expect((await register('nul@example.com', PASSWORD, 'a\u0000b')).statusCode).toBe(400);
    expect((await register('nu\u0000l@example.com')).statusCode).toBe(400);
    expect((await login('nu\u0000l@example.com', PASSWORD)).statusCode).toBe(401);
  });
});

describe('C6 very long login email', () => {
  it('C6: a very long login email is a 401, never 500', async () => {
    const { randomBytes } = await import('node:crypto');
    const huge = `${randomBytes(20_000).toString('base64url')}@example.com`;
    expect((await login(huge, PASSWORD)).statusCode).toBe(401);
  });
});
