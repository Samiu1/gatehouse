import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { deliverDue, startWebhookWorker } from '../../src/workers/webhooks.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent } from '../helpers/events.js';
import { bearer, seedUser, type TestUser } from '../helpers/fixtures.js';
import { joinTeam, seedTeam } from '../helpers/teams.js';

let app: FastifyInstance;
const call = caller(() => app);
const GOOD = '4242424242424242';
const BASE = 1;

interface Hit { path: string; headers: IncomingMessage['headers']; body: string }
let hits: Hit[] = [];
let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => res.writeHead(200).end('ok');
let server: Server;
let port = 0;
const hookUrl = (path = '/hook') => `http://localhost:${port}${path}`;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { hits.push({ path: req.url ?? '', headers: req.headers, body }); handler(req, res); });
  });
  await new Promise<void>((r) => server.listen(0, r));
  port = (server.address() as AddressInfo).port;
  app = await makeApp({ config: { webhookAllowedHosts: ['localhost'], webhookRetryBaseSeconds: BASE } });
});
beforeEach(async () => {
  await resetDb();
  hits = [];
  handler = (_req, res) => res.writeHead(200).end('ok');
});
afterAll(async () => {
  await app.close();
  await closeTestPool();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const deliver = (timeoutMs = 2000) =>
  deliverDue(testPool(), { retryBaseSeconds: BASE, allowedHosts: ['localhost'], timeoutMs });
const makeDue = () => testPool().query(`UPDATE webhook_events SET next_attempt_at = now() WHERE status = 'pending'`);
const count = async (sql: string, params: unknown[] = []) =>
  (await testPool().query(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0].n as number;

let n = 0;
async function buyAndPay(eventId: string, ttId: string, u: TestUser, pay = true) {
  const res = await app.inject({
    method: 'POST', url: `/api/events/${eventId}/orders`,
    headers: { ...bearer(u), 'content-type': 'application/json', 'idempotency-key': `h-${++n}` },
    payload: JSON.stringify({ items: [{ ticket_type_id: ttId, quantity: 2 }] }),
  });
  const order = res.json().order;
  if (!pay) return { order, tickets: [] as { id: string; code: string }[] };
  const paid = await call('POST', `/api/orders/${order.id}/pay`, u, { card_number: GOOD });
  return paid.json() as { order: { id: string }; tickets: { id: string; code: string }[] };
}

async function setup(events: string[] = ['order.paid', 'order.refunded', 'ticket.checked_in', 'waitlist.promoted', 'event.cancelled']) {
  const s = await seedPublishedEvent(() => app, [{ name: 'GA', price_cents: 2500, quantity: 4, max_per_order: 4 }]);
  const res = await call('POST', `/api/orgs/${s.orgId}/webhooks`, s.owner, { url: hookUrl(), events });
  if (res.statusCode !== 201) throw new Error(res.body);
  const buyer = await seedUser();
  return { ...s, tt: s.tts[0]!.id, buyer, webhook: res.json().webhook, secret: res.json().secret as string, base: `/api/orgs/${s.orgId}/webhooks` };
}

const verify = (h: Hit, secret: string) => {
  const ts = h.headers['x-gatehouse-timestamp'] as string;
  const expected = `sha256=${createHmac('sha256', secret).update(`${ts}.${h.body}`).digest('hex')}`;
  return h.headers['x-gatehouse-signature'] === expected;
};

describe('H1, H2 manage webhooks', () => {
  it('H1: owner creates (201 {webhook, secret}), lists without secrets, deletes (204)', async () => {
    const s = await setup(['order.paid']);
    expect(Object.keys(s.webhook).sort()).toEqual(['created_at', 'events', 'id', 'url']);
    expect(s.webhook).toMatchObject({ url: hookUrl(), events: ['order.paid'] });
    expect(s.secret.length).toBeGreaterThanOrEqual(32);
    const list = await call('GET', s.base, s.owner);
    expect(list.statusCode).toBe(200);
    expect(Object.keys(list.json()).sort()).toEqual(['items', 'next_cursor']);
    expect(list.body).not.toContain(s.secret);
    expect(Object.keys(list.json().items[0]).sort()).toEqual(['created_at', 'events', 'id', 'url']);
    const del = await call('DELETE', `${s.base}/${s.webhook.id}`, s.owner);
    expect(del.statusCode).toBe(204);
    expect((await call('DELETE', `${s.base}/${s.webhook.id}`, s.owner)).statusCode).toBe(404);
    expect((await call('GET', s.base, s.owner)).json().items).toEqual([]);
  });

  it('H1/H2/H9: staff 403, outsider 404, no token 401; bad bodies 400', async () => {
    const s = await setup(['order.paid']);
    const ok = { url: hookUrl(), events: ['order.paid'] };
    expect((await call('POST', s.base, s.staff, ok)).statusCode).toBe(403);
    expect((await call('GET', s.base, s.staff)).statusCode).toBe(403);
    expect((await call('DELETE', `${s.base}/${s.webhook.id}`, s.staff)).statusCode).toBe(403);
    expect((await call('GET', `${s.base}/${s.webhook.id}/deliveries`, s.staff)).statusCode).toBe(403);
    expect((await call('POST', s.base, s.outsider, ok)).statusCode).toBe(404);
    expect((await call('POST', s.base, undefined, ok)).statusCode).toBe(401);
    expect((await call('POST', s.base, s.staff, '{bad')).statusCode).toBe(403);
    for (const body of [
      {}, { url: hookUrl() }, { events: ['order.paid'] }, { url: 5, events: ['order.paid'] },
      { url: `${hookUrl()}?${'a'.repeat(2049)}`, events: ['order.paid'] }, { url: 'ftp://localhost/x', events: ['order.paid'] },
      { url: 'http://127.0.0.1/x', events: ['order.paid'] }, { url: 'http://169.254.169.254/', events: ['order.paid'] },
      { ...ok, events: [] }, { ...ok, events: ['order.made'] }, { ...ok, events: 'order.paid' }, { ...ok, events: ['order.paid', 'order.paid'] },
      { ...ok, extra: 1 }, '{bad',
    ]) {
      const res = await call('POST', s.base, s.owner, body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    expect((await call('DELETE', `${s.base}/nope`, s.owner)).statusCode).toBe(404);
    const other = await setup(['order.paid']);
    expect((await call('DELETE', `${s.base}/${other.webhook.id}`, s.owner)).statusCode).toBe(404);
  });
});

describe('H3-H8 delivery', () => {
  it('H3/H4/H5: paying writes an outbox row (no delivery in the request); the worker POSTs a signed body without codes', async () => {
    const s = await setup(['order.paid']);
    const paid = await buyAndPay(s.event.id, s.tt, s.buyer);
    expect(hits).toHaveLength(0);
    expect(await count(`webhook_events WHERE status = 'pending'`)).toBe(1);
    expect(await deliver()).toBe(1);
    expect(hits).toHaveLength(1);
    const h = hits[0]!;
    expect(h.headers['content-type']).toMatch(/^application\/json/);
    expect(h.headers['x-gatehouse-timestamp']).toMatch(/^\d{10}$/);
    expect(Math.abs(Number(h.headers['x-gatehouse-timestamp']) - Date.now() / 1000)).toBeLessThan(10);
    expect(verify(h, s.secret)).toBe(true);
    const body = JSON.parse(h.body);
    expect(Object.keys(body).sort()).toEqual(['created_at', 'data', 'id', 'type']);
    expect(body.type).toBe('order.paid');
    expect(body.data.order).toMatchObject({ id: paid.order.id, status: 'paid' });
    expect(body.data.tickets).toHaveLength(2);
    for (const t of paid.tickets) expect(h.body).not.toContain(t.code);
    expect(h.body).not.toMatch(/"code"/);
    expect(await count(`webhook_events WHERE status = 'delivered'`)).toBe(1);
    expect(await deliver()).toBe(0);
  });

  it('H6/H8: non-2xx fails and retries with BASE * 2^(attempt-1); 5 attempts at most, same id each time', async () => {
    const s = await setup(['order.paid']);
    handler = (_req, res) => res.writeHead(500).end();
    await buyAndPay(s.event.id, s.tt, s.buyer);
    const waits: number[] = [];
    for (let i = 1; i <= 5; i++) {
      await deliver();
      const { rows } = await testPool().query(
        `SELECT status, attempts, extract(epoch FROM next_attempt_at - now())::float AS wait FROM webhook_events`,
      );
      expect(rows[0].attempts).toBe(i);
      if (i < 5) {
        expect(rows[0].status).toBe('pending');
        waits.push(Math.round(rows[0].wait));
        await makeDue();
      } else expect(rows[0].status).toBe('failed');
    }
    expect(waits).toEqual([BASE, BASE * 2, BASE * 4, BASE * 8]);
    await makeDue();
    expect(await deliver()).toBe(0);
    expect(hits).toHaveLength(5);
    expect(new Set(hits.map((h) => JSON.parse(h.body).id)).size).toBe(1);
    const page = await call('GET', `${s.base}/${s.webhook.id}/deliveries?limit=3`, s.owner);
    expect(page.statusCode).toBe(200);
    expect(page.json().items).toHaveLength(3);
    expect(Object.keys(page.json().items[0]).sort()).toEqual(['created_at', 'event_type', 'id', 'status_code', 'webhook_event_id']);
    expect(page.json().items[0]).toMatchObject({ status_code: 500, event_type: 'order.paid' });
    const rest = await call('GET', `${s.base}/${s.webhook.id}/deliveries?cursor=${encodeURIComponent(page.json().next_cursor)}`, s.owner);
    expect(rest.json().items).toHaveLength(2);
  });

  it('H6: a redirect is a failure and is not followed; a timeout and a refused connection record status_code null', async () => {
    const s = await setup(['order.paid']);
    handler = (req, res) => (req.url === '/hook' ? res.writeHead(302, { location: hookUrl('/elsewhere') }).end() : res.writeHead(200).end());
    await buyAndPay(s.event.id, s.tt, s.buyer);
    await deliver();
    expect(hits.map((h) => h.path)).toEqual(['/hook']);
    handler = () => {};
    await makeDue();
    await deliver(300);
    await testPool().query(`UPDATE webhooks SET url = 'http://localhost:1/hook'`);
    await makeDue();
    await deliver();
    const codes = (await testPool().query('SELECT status_code FROM webhook_deliveries ORDER BY seq')).rows.map((r) => r.status_code);
    expect(codes).toEqual([302, null, null]);
    expect((await testPool().query('SELECT status, attempts FROM webhook_events')).rows[0]).toEqual({ status: 'pending', attempts: 3 });
  });

  it('H6: once the status arrives the connection is closed; a trickled body cannot hold the socket', async () => {
    const s = await setup(['order.paid']);
    let open = 0;
    handler = (_req, res) => {
      open++;
      res.writeHead(200, { 'content-type': 'text/plain' });
      const drip = setInterval(() => res.write('a'), 50);
      res.on('close', () => { clearInterval(drip); open--; });
    };
    await buyAndPay(s.event.id, s.tt, s.buyer);
    await deliver();
    await new Promise((r) => setTimeout(r, 300));
    expect(open).toBe(0);
    expect((await testPool().query('SELECT status FROM webhook_events')).rows[0].status).toBe('delivered');
  });

  it('H7: concurrent workers deliver each event exactly once; an idempotent replay adds no event', async () => {
    const s = await setup(['order.paid']);
    for (let i = 0; i < 2; i++) await buyAndPay(s.event.id, s.tt, await seedUser());
    await Promise.all([deliver(), deliver(), deliver(), deliver()]);
    expect(hits).toHaveLength(2);
    expect(new Set(hits.map((h) => JSON.parse(h.body).id)).size).toBe(2);
    expect(await count('webhook_deliveries')).toBe(2);
  });

  it('H7: an event claimed by a worker that died is re-sent with the same id once its lease expires', async () => {
    const s = await setup(['order.paid']);
    await buyAndPay(s.event.id, s.tt, s.buyer);
    const id = (await testPool().query('SELECT id FROM webhook_events')).rows[0].id;
    await testPool().query(`UPDATE webhook_events SET attempts = 1, next_attempt_at = now() + interval '1 minute'`);
    expect(await deliver()).toBe(0);
    await makeDue();
    await deliver();
    expect(JSON.parse(hits[0]!.body).id).toBe(id);
  });

  it('H9: delivery re-checks the address: a webhook pointing at a private IP is never contacted', async () => {
    const s = await setup(['order.paid']);
    await testPool().query(`UPDATE webhooks SET url = $1`, [`http://127.0.0.1:${port}/hook`]);
    await buyAndPay(s.event.id, s.tt, s.buyer);
    await deliver();
    expect(hits).toHaveLength(0);
    expect((await testPool().query('SELECT status_code FROM webhook_deliveries')).rows).toEqual([{ status_code: null }]);
  });

  it('H2/H3: each trigger fires its type only to subscribers: refunded, checked_in, waitlist.promoted (+order.paid if free), event.cancelled', async () => {
    const s = await setup();
    const free = await call('POST', `/api/orgs/${s.orgId}/events/${s.event.id}/ticket-types`, s.owner, { name: 'Free', price_cents: 0, quantity: 1 });
    const freeTt = free.json().ticket_type.id;
    const paid = await buyAndPay(s.event.id, s.tt, s.buyer);
    await call('POST', `/api/orgs/${s.orgId}/events/${s.event.id}/check-in`, s.staff, { code: paid.tickets[0]!.code });
    const holder = await seedUser();
    await app.inject({
      method: 'POST', url: `/api/events/${s.event.id}/orders`,
      headers: { ...bearer(holder), 'content-type': 'application/json', 'idempotency-key': 'free' },
      payload: JSON.stringify({ items: [{ ticket_type_id: freeTt, quantity: 1 }] }),
    });
    const waiter = await seedUser();
    expect((await call('POST', `/api/events/${s.event.id}/ticket-types/${freeTt}/waitlist`, waiter)).statusCode).toBe(201);
    const freeTicket = (await testPool().query('SELECT id FROM tickets WHERE ticket_type_id = $1', [freeTt])).rows[0].id;
    const freeOrder = (await testPool().query('SELECT order_id FROM tickets WHERE id = $1', [freeTicket])).rows[0].order_id;
    await app.inject({
      method: 'POST', url: `/api/orgs/${s.orgId}/orders/${freeOrder}/refunds`,
      headers: { ...bearer(s.owner), 'content-type': 'application/json', 'idempotency-key': 'rf' },
      payload: JSON.stringify({ ticket_ids: [freeTicket] }),
    });
    await app.inject({
      method: 'POST', url: `/api/orgs/${s.orgId}/orders/${paid.order.id}/refunds`,
      headers: { ...bearer(s.owner), 'content-type': 'application/json', 'idempotency-key': 'r1' },
      payload: JSON.stringify({ ticket_ids: [paid.tickets[1]!.id] }),
    });
    await call('POST', `/api/orgs/${s.orgId}/events/${s.event.id}/cancel`, s.owner);
    const types = (await testPool().query('SELECT event_type FROM webhook_events ORDER BY created_at, id')).rows.map((r) => r.event_type);
    expect(types.filter((t) => t === 'order.paid')).toHaveLength(3);
    expect(types.filter((t) => t === 'ticket.checked_in')).toHaveLength(1);
    expect(types.filter((t) => t === 'waitlist.promoted')).toHaveLength(1);
    expect(types.filter((t) => t === 'order.refunded')).toHaveLength(3);
    expect(types.filter((t) => t === 'event.cancelled')).toHaveLength(1);
    const payloads = (await testPool().query('SELECT payload_json FROM webhook_events')).rows.map((r) => r.payload_json as string);
    for (const p of payloads) expect(p).not.toMatch(/"code"/);
    const cancelled = JSON.parse(payloads.find((p) => p.includes('"event.cancelled"'))!);
    expect(cancelled.data.event).toMatchObject({ id: s.event.id, status: 'cancelled' });
    const checked = JSON.parse(payloads.find((p) => p.includes('"ticket.checked_in"'))!);
    expect(checked.data.ticket).toMatchObject({ id: paid.tickets[0]!.id, status: 'checked_in' });
    const promoted = JSON.parse(payloads.find((p) => p.includes('"waitlist.promoted"'))!);
    expect(promoted.data.order).toMatchObject({ user_id: waiter.id, status: 'paid' });
    const refunded = JSON.parse(payloads.find((p) => p.includes('"order.refunded"'))!);
    expect(Object.keys(refunded.data).sort()).toEqual(['order', 'refund']);
  });

  it('H2: a webhook only receives subscribed types', async () => {
    const s = await setup(['event.cancelled']);
    await buyAndPay(s.event.id, s.tt, s.buyer);
    expect(await count('webhook_events')).toBe(0);
  });
});

describe('Phase 8 review fixes', () => {
  it('H5: deleting a webhook while an order is being paid never fails the payment', async () => {
    const s = await setup(['order.paid']);
    const { order } = await buyAndPay(s.event.id, s.tt, s.buyer, false);
    const client = await testPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM webhooks WHERE id = $1', [s.webhook.id]);
      const paying = call('POST', `/api/orders/${order.id}/pay`, s.buyer, { card_number: GOOD });
      await new Promise((r) => setTimeout(r, 300));
      await client.query('COMMIT');
      const res = await paying;
      expect(res.statusCode, res.body).toBe(200);
    } finally {
      client.release();
    }
    expect(await count('webhook_events')).toBe(0);
  });

  it('H5/H7: one org with slow receivers cannot hold up delivery for other orgs', async () => {
    const slow = await setup(['order.paid']);
    const fast = await setup(['order.paid']);
    await testPool().query('UPDATE webhooks SET url = $2 WHERE id = $1', [slow.webhook.id, hookUrl('/slow')]);
    await testPool().query(
      `INSERT INTO webhook_events (id, webhook_id, event_type, payload_json, next_attempt_at)
       SELECT 'slow' || g, $1, 'order.paid', '{}', now() - interval '1 minute' FROM generate_series(1, 40) g`,
      [slow.webhook.id],
    );
    await testPool().query(
      `INSERT INTO webhook_events (id, webhook_id, event_type, payload_json) VALUES ('fast1', $1, 'order.paid', '{}')`,
      [fast.webhook.id],
    );
    handler = (req, res) => (req.url === '/slow' ? undefined : res.writeHead(200).end());
    const stop = startWebhookWorker(
      testPool(),
      { retryBaseSeconds: BASE, allowedHosts: ['localhost'], timeoutMs: 2500 },
      () => {},
    );
    const started = Date.now();
    while (!hits.some((h) => h.path === '/hook') && Date.now() - started < 4000) await new Promise((r) => setTimeout(r, 25));
    const elapsed = Date.now() - started;
    await stop();
    expect(elapsed).toBeLessThan(1500);
    expect(hits.filter((h) => h.path === '/slow').length).toBeLessThanOrEqual(8);
  });
});

describe('AD12 lead webhooks', () => {
  async function teamSetup() {
    const s = await setup(['order.paid']);
    const lead = await seedUser();
    await testPool().query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'staff')`, [s.orgId, lead.id]);
    const music = await seedTeam(s.orgId, 'Music');
    const sports = await seedTeam(s.orgId, 'Sports');
    await joinTeam(music, lead.id, 'lead');
    await testPool().query('UPDATE events SET team_id = $2 WHERE id = $1', [s.event.id, music]);
    const other = await seedPublishedEvent(() => app, [{ name: 'GA', price_cents: 1000, quantity: 4 }]);
    await testPool().query('UPDATE events SET org_id = $2, team_id = $3 WHERE id = $1', [other.event.id, s.orgId, sports]);
    const created = await call('POST', s.base, lead, { url: hookUrl('/lead'), events: ['order.paid'] });
    return { ...s, lead, music, sports, other, leadHook: created };
  }

  it('AD12: a lead creates and sees only their own webhooks; others are 404 to them', async () => {
    const s = await teamSetup();
    expect(s.leadHook.statusCode, s.leadHook.body).toBe(201);
    const mine = (await call('GET', s.base, s.lead)).json().items;
    expect(mine.map((w: { id: string }) => w.id)).toEqual([s.leadHook.json().webhook.id]);
    expect((await call('GET', s.base, s.owner)).json().items).toHaveLength(2);
    expect((await call('DELETE', `${s.base}/${s.webhook.id}`, s.lead)).statusCode).toBe(404);
    expect((await call('GET', `${s.base}/${s.webhook.id}/deliveries`, s.lead)).statusCode).toBe(404);
    expect((await call('GET', `${s.base}/${s.leadHook.json().webhook.id}/deliveries`, s.lead)).statusCode).toBe(200);
    expect((await call('DELETE', `${s.base}/${s.leadHook.json().webhook.id}`, s.owner)).statusCode).toBe(204);
  });

  it('AD12: lead webhooks get only events the creator leads at fire time; owner webhooks get everything', async () => {
    const s = await teamSetup();
    const leadHookId = s.leadHook.json().webhook.id;
    await buyAndPay(s.event.id, s.tt, s.buyer);
    await buyAndPay(s.other.event.id, s.other.tts[0]!.id, await seedUser());
    const byHook = async (id: string) => count('webhook_events WHERE webhook_id = $1', [id]);
    expect(await byHook(leadHookId)).toBe(1);
    expect(await byHook(s.webhook.id)).toBe(2);
    await call('DELETE', `/api/orgs/${s.orgId}/teams/${s.music}/members/${s.lead.id}`, s.owner);
    await buyAndPay(s.event.id, s.tt, await seedUser());
    expect(await byHook(leadHookId)).toBe(1);
    expect(await byHook(s.webhook.id)).toBe(3);
    expect(newId()).toBeTruthy();
  });
});
