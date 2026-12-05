import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../../src/http/errors.js';
import { assertKnownFields, readBody } from '../../src/http/validate.js';
import { migrate } from '../../src/db/migrate.js';
import { createPool } from '../../src/db/pool.js';
import { closeTestPool, makeApp, testPool } from '../helpers/app.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await makeApp({
    setup: (a) => {
      // Test-only routes that model the real handler shape: guard, then readBody().
      a.post('/api/__echo', async (req) => ({ body: readBody(req) }));
      a.post('/api/__strict', async (req) => {
        const body = readBody(req);
        assertKnownFields(body, ['name', 'slug']);
        return { body };
      });
      a.post('/api/__guarded', async (req) => {
        throw new AppError('forbidden', 'nope');
        readBody(req);
      });
      a.get('/api/__crash', async () => {
        throw new Error('SELECT secret FROM internal_table');
      });
      a.get('/api/__sold_out', async () => {
        throw new AppError('sold_out', 'Sold out');
      });
    },
  });
});

afterAll(async () => {
  await app.close();
  await closeTestPool();
});

describe('C2/C3 health', () => {
  it('C3: GET /api/health returns 200 {status:"ok"}', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('C2: routes live under /api only (GET /health is 404)', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
  });

  it('C3: health is 503 in the error format when the DB is unreachable', async () => {
    const deadPool = createPool('postgres://x:y@127.0.0.1:1/none', 1);
    const dead = await makeApp({ pool: deadPool });
    const res = await dead.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('service_unavailable');
    await dead.close();
    await deadPool.end();
  });

  it('C3: migrations are tracked and re-running applies nothing', async () => {
    expect(await migrate(testPool())).toEqual([]);
    const { rows } = await testPool().query('SELECT name FROM schema_migrations');
    expect(rows.map((r) => r.name)).toContain('001_init.sql');
  });
});

describe('C5 error format', () => {
  it('C5: unknown route returns 404 not_found', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'Not found' } });
  });

  it('C5: AppError maps to its exact status and code', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/__sold_out' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: { code: 'sold_out', message: 'Sold out' } });
  });

  it('C5: a crash returns 500 internal_error without leaking the message', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/__crash' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
    expect(res.body).not.toContain('SELECT');
  });
});

describe('C6 body handling', () => {
  const json = { 'content-type': 'application/json' };

  it('C6: malformed JSON is 400 validation_error, not 500', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__echo', headers: json, payload: '{"a":' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });

  it('C6/C10: malformed JSON is deferred until after guards (403 wins)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__guarded', headers: json, payload: '{bad' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('forbidden');
  });

  it('C6: empty body with JSON content type is treated as {}', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__echo', headers: json, payload: '' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ body: {} });
  });

  it('C6: bodyless POST without content type is treated as {}', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__echo' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ body: {} });
  });

  it('C6: unsupported content type is 400 validation_error, never 415', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/__echo', headers: { 'content-type': 'text/plain' }, payload: 'hi',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_error');
  });

  it('C6: non-object JSON body is 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/__echo', headers: json, payload: '[1,2]' });
    expect(res.statusCode).toBe(400);
  });

  it('C6: JSON body over 1 MB is 413 payload_too_large', async () => {
    const payload = JSON.stringify({ a: 'x'.repeat(1_100_000) });
    const res = await app.inject({ method: 'POST', url: '/api/__echo', headers: json, payload });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
  });

  it('C6: unknown body fields are rejected with 400 validation_error (D33)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/__strict', headers: json, payload: '{"name":"a","role":"owner"}',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toEqual({ code: 'validation_error', message: 'Unknown field: role' });
  });

  it('C6: only known fields (all optional at this layer) pass', async () => {
    const ok = await app.inject({ method: 'POST', url: '/api/__strict', headers: json, payload: '{"slug":"x"}' });
    expect(ok.statusCode).toBe(200);
    const empty = await app.inject({ method: 'POST', url: '/api/__strict' });
    expect(empty.statusCode).toBe(200);
  });

  it('C6: __proto__ keys are stripped', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/__echo', headers: json, payload: '{"__proto__":{"x":1},"a":1}',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ body: { a: 1 } });
  });
});

describe('C8 paths', () => {
  it('C8: malformed percent-encoding in the path is 404, not a crash', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/orders/%E0%A4%A' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('not_found');
  });
});

describe('C12 log redaction', () => {
  it('C12: authorization, password, card_number, secret and token are redacted', async () => {
    const lines: string[] = [];
    const logged = await makeApp({ logger: { level: 'info', stream: { write: (m) => lines.push(m) } } });
    logged.log.info(
      {
        req: { headers: { authorization: 'Bearer abc123' } },
        body: { password: 'hunter22hunter', card_number: '4242424242424242', secret: 's3', token: 't0k' },
      },
      'probe',
    );
    const out = lines.join('');
    for (const leaked of ['abc123', 'hunter22hunter', '4242424242424242', '"s3"', 't0k']) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain('[redacted]');
    await logged.close();
  });
});
