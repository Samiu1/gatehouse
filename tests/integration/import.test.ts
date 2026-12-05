import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent, setStatus } from '../helpers/events.js';
import { bearer, seedUser, type TestUser } from '../helpers/fixtures.js';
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

const BOUNDARY = '----gatehouse-test-boundary';
type Part = { name: string; filename?: string; content: string | Buffer };

function multipart(parts: Part[]): Buffer {
  const chunks: Buffer[] = [];
  for (const p of parts) {
    const disposition = `form-data; name="${p.name}"${p.filename ? `; filename="${p.filename}"` : ''}`;
    const type = p.filename ? 'Content-Type: text/csv\r\n' : '';
    chunks.push(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: ${disposition}\r\n${type}\r\n`));
    chunks.push(Buffer.isBuffer(p.content) ? p.content : Buffer.from(p.content, 'utf8'));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
}

async function setup(quantity = 4) {
  const s = await seedPublishedEvent(() => app, [
    { name: 'GA', price_cents: 2500, quantity, max_per_order: 4 },
    { name: 'VIP', price_cents: 9000, quantity: 2, max_per_order: 2 },
  ]);
  const url = `${s.base}/${s.event.id}/attendees/import`;
  const upload = (user: TestUser | undefined, csv: string | Buffer, extra: Part[] = []) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...(user ? bearer(user) : {}), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipart([...extra, { name: 'file', filename: 'a.csv', content: csv }]),
    });
  return { ...s, url, upload };
}

const tickets = () =>
  testPool()
    .query(
      `SELECT t.holder_email, t.holder_name, t.price_cents::int AS price, t.order_id, t.status, tt.name AS tt, t.code
         FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id ORDER BY t.seq`,
    )
    .then((r) => r.rows);
const count = async (table: string) => (await testPool().query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

describe('CI1 import route', () => {
  it('CI1/CI3: owner and staff import; 200 {imported, errors}; comp tickets with price 0, no order, no ledger', async () => {
    const s = await setup();
    const res = await s.upload(s.owner, 'email,name,ticket_type\r\nann@x.test,Ann,GA\r\nbob@x.test,Bob,VIP\r\n');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ imported: 2, errors: [] });
    const staff = await s.upload(s.staff, 'email,name,ticket_type\ncat@x.test,Cat,GA');
    expect(staff.json()).toEqual({ imported: 1, errors: [] });
    const rows = await tickets();
    expect(rows.map((r) => [r.holder_email, r.holder_name, r.tt, r.price, r.order_id, r.status])).toEqual([
      ['ann@x.test', 'Ann', 'GA', 0, null, 'valid'],
      ['bob@x.test', 'Bob', 'VIP', 0, null, 'valid'],
      ['cat@x.test', 'Cat', 'GA', 0, null, 'valid'],
    ]);
    expect(new Set(rows.map((r) => r.code)).size).toBe(3);
    expect(await count('ledger_entries')).toBe(0);
    expect(await count('orders')).toBe(0);
    const tt = await call('GET', `/api/events/${s.event.id}`, undefined);
    const ga = tt.json().ticket_types?.find((t: { name: string }) => t.name === 'GA');
    if (ga) expect(ga.remaining).toBe(2);
    const att = await call('GET', `${s.base}/${s.event.id}/attendees?q=ann`, s.owner);
    expect(att.json().items).toHaveLength(1);
  });

  it('CI1: 401 without a token, 404 for outsiders, unknown events and bad ids', async () => {
    const s = await setup();
    const csv = 'email,name,ticket_type\nann@x.test,Ann,GA\n';
    expect((await s.upload(undefined, csv)).statusCode).toBe(401);
    expect((await s.upload(s.outsider, csv)).statusCode).toBe(404);
    const other = await app.inject({
      method: 'POST',
      url: `${s.base}/AAAAAAAAAAAAAAAAAAAAAA/attendees/import`,
      headers: { ...bearer(s.owner), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipart([{ name: 'file', filename: 'a.csv', content: csv }]),
    });
    expect(other.statusCode).toBe(404);
    expect(await count('tickets')).toBe(0);
  });

  it('CI1: 400 when the file field is missing, the body is not multipart, or headers are missing or repeated', async () => {
    const s = await setup();
    const noFile = await app.inject({
      method: 'POST', url: s.url,
      headers: { ...bearer(s.owner), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipart([{ name: 'other', content: 'x' }]),
    });
    expect(noFile.statusCode).toBe(400);
    const wrongField = await app.inject({
      method: 'POST', url: s.url,
      headers: { ...bearer(s.owner), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipart([{ name: 'upload', filename: 'a.csv', content: 'email,name,ticket_type\n' }]),
    });
    expect(wrongField.statusCode).toBe(400);
    expect((await call('POST', s.url, s.owner, { file: 'email,name,ticket_type' })).statusCode).toBe(400);
    const garbage = await app.inject({
      method: 'POST', url: s.url,
      headers: { ...bearer(s.owner), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: 'not multipart at all',
    });
    expect(garbage.statusCode).toBe(400);
    for (const csv of ['', 'email,name\nann@x.test,Ann\n', 'mail,name,ticket_type\n', 'email,name,ticket_type,email\n', '"email,name,ticket_type\n']) {
      const res = await s.upload(s.owner, csv);
      expect(res.statusCode, JSON.stringify(csv)).toBe(400);
      expect(res.json().error.code).toBe('validation_error');
    }
    expect(await count('tickets')).toBe(0);
  });

  it('CI1: a cancelled event is 409 event_cancelled; a bad file still 400 first', async () => {
    const s = await setup();
    await setStatus(s.event.id, 'cancelled');
    const res = await s.upload(s.owner, 'email,name,ticket_type\nann@x.test,Ann,GA\n');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('event_cancelled');
    expect((await s.upload(s.owner, 'email,name\n')).statusCode).toBe(400);
  });

  it('AD9: staff in another team get 404 for a hidden event', async () => {
    const s = await setup();
    const music = await seedTeam(s.orgId, 'Music');
    const sports = await seedTeam(s.orgId, 'Sports');
    await joinTeam(sports, s.staff.id);
    await testPool().query('UPDATE events SET team_id = $2 WHERE id = $1', [s.event.id, music]);
    expect((await s.upload(s.staff, 'email,name,ticket_type\nann@x.test,Ann,GA\n')).statusCode).toBe(404);
    await joinTeam(music, s.staff.id);
    expect((await s.upload(s.staff, 'email,name,ticket_type\nann@x.test,Ann,GA\n')).statusCode).toBe(200);
  });
});

describe('CI2 file format', () => {
  it('CI2: strips a UTF-8 BOM; header names are case- and space-insensitive in any order; quoted fields and CRLF', async () => {
    const s = await setup();
    const csv = '﻿ Ticket_Type , NAME,Email\r\nGA,"Smith, ""Jo""",jo@x.test\r\nVIP,"Multi\nLine Ünïcode",u@x.test';
    const res = await s.upload(s.owner, csv);
    expect(res.json()).toEqual({ imported: 2, errors: [] });
    expect((await tickets()).map((r) => r.holder_name)).toEqual(['Smith, "Jo"', 'Multi\nLine Ünïcode']);
  });

  it('CI2: names are stored verbatim (formula text is only neutralised on export)', async () => {
    const s = await setup();
    await s.upload(s.owner, "email,name,ticket_type\nf@x.test,=HYPERLINK(\"x\"),GA\n");
    expect((await tickets())[0].holder_name).toBe('=HYPERLINK("x")');
  });

  it('CI2: a file that is not UTF-8 is 400', async () => {
    const s = await setup();
    const latin1 = Buffer.from('email,name,ticket_type\nz@x.test,Zo\xe9,GA\n', 'latin1');
    const res = await s.upload(s.owner, latin1);
    expect(res.statusCode).toBe(400);
    expect(await count('tickets')).toBe(0);
  });
});

describe('CI4 row errors', () => {
  it('CI4: invalid rows are skipped and reported by data row number; valid rows are imported; blank lines ignored', async () => {
    const s = await setup();
    const csv = [
      'email,name,ticket_type',
      'ok1@x.test,One,GA',
      'not-an-email,Two,GA',
      'three@x.test,,GA',
      'four@x.test,Four,Balcony',
      'five@x.test,Five',
      'six@x.test,Six,GA,extra',
      `seven@x.test,${'n'.repeat(201)},GA`,
      'eight@x.test,Ei\u0000ght,GA',
      '',
      'ok2@x.test,Nine,vip',
      'ok3@x.test,Ten,VIP',
    ].join('\n');
    const res = await s.upload(s.owner, csv);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.imported).toBe(2);
    expect(body.errors.map((e: { row: number }) => e.row)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
    for (const e of body.errors) {
      expect(Object.keys(e).sort()).toEqual(['reason', 'row']);
      expect(typeof e.reason).toBe('string');
      expect(e.reason.length).toBeGreaterThan(0);
    }
    expect((await tickets()).map((r) => r.holder_email)).toEqual(['ok1@x.test', 'ok3@x.test']);
  });

  it('CI4: a row with broken quoting is a row error, not a file error; other rows still import', async () => {
    const s = await setup();
    const res = await s.upload(s.owner, 'email,name,ticket_type\na@x.test,"A"b,GA\nb@x.test,B,GA\n');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().imported).toBe(1);
    expect(res.json().errors).toEqual([{ row: 1, reason: expect.stringMatching(/quot/i) }]);
    expect((await tickets()).map((r) => r.holder_email)).toEqual(['b@x.test']);
  });

  it('CI4: a header with no data rows imports nothing', async () => {
    const s = await setup();
    expect((await s.upload(s.owner, 'email,name,ticket_type\n')).json()).toEqual({ imported: 0, errors: [] });
  });
});

describe('CI5 inventory', () => {
  it('CI5: valid rows needing more than remaining for any type reject the whole import with 409 sold_out', async () => {
    const s = await setup();
    const rows = ['email,name,ticket_type', 'a@x.test,A,GA', 'b@x.test,B,VIP', 'c@x.test,C,VIP', 'd@x.test,D,VIP'];
    const res = await s.upload(s.owner, rows.join('\n'));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('sold_out');
    expect(await count('tickets')).toBe(0);
    const ok = await s.upload(s.owner, rows.slice(0, 4).join('\n'));
    expect(ok.json()).toEqual({ imported: 3, errors: [] });
    expect((await s.upload(s.owner, 'email,name,ticket_type\ne@x.test,E,VIP')).statusCode).toBe(409);
  });

  it('CI5: people still on the waitlist count against remaining, as in the public remaining', async () => {
    const s = await setup(1);
    const buyer = await seedUser();
    const order = await app.inject({
      method: 'POST', url: `/api/events/${s.event.id}/orders`,
      headers: { ...bearer(buyer), 'content-type': 'application/json', 'idempotency-key': 'sold' },
      payload: JSON.stringify({ items: [{ ticket_type_id: s.tts[0]!.id, quantity: 1 }] }),
    });
    expect(order.statusCode).toBe(201);
    const waiter = await seedUser();
    expect((await call('POST', `/api/events/${s.event.id}/ticket-types/${s.tts[0]!.id}/waitlist`, waiter)).statusCode).toBe(201);
    // The hold lapses while the event is no longer on sale, so nobody is promoted and the unit is owed to the waiter.
    await testPool().query(`UPDATE orders SET expires_at = now() - interval '1 second'`);
    await testPool().query(`UPDATE events SET starts_at = now() - interval '1 hour' WHERE id = $1`, [s.event.id]);
    const res = await s.upload(s.owner, 'email,name,ticket_type\na@x.test,A,GA');
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.code).toBe('sold_out');
  });

  it('CI5: live pending holds count against remaining', async () => {
    const s = await setup(2);
    const buyer = await seedUser();
    const order = await app.inject({
      method: 'POST', url: `/api/events/${s.event.id}/orders`,
      headers: { ...bearer(buyer), 'content-type': 'application/json', 'idempotency-key': 'hold' },
      payload: JSON.stringify({ items: [{ ticket_type_id: s.tts[0]!.id, quantity: 1 }] }),
    });
    expect(order.statusCode).toBe(201);
    expect((await s.upload(s.owner, 'email,name,ticket_type\na@x.test,A,GA\nb@x.test,B,GA')).statusCode).toBe(409);
    expect((await s.upload(s.owner, 'email,name,ticket_type\na@x.test,A,GA')).statusCode).toBe(200);
  });

  it('CI5: concurrent imports never oversell', async () => {
    const s = await setup(4);
    const csv = 'email,name,ticket_type\na@x.test,A,GA\nb@x.test,B,GA\nc@x.test,C,GA';
    const results = await Promise.all([s.upload(s.owner, csv), s.upload(s.staff, csv), s.upload(s.owner, csv)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
    expect(await count('tickets')).toBe(3);
  });
});

describe('CI6 limits', () => {
  it('CI6: a file over 1,048,576 bytes is 413 payload_too_large', async () => {
    const s = await setup();
    const big = `email,name,ticket_type\na@x.test,${'x'.repeat(1_048_576)},GA\n`;
    const res = await s.upload(s.owner, big);
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
  });

  it('CI6: 1,000 data rows are accepted; 1,001 are 413', async () => {
    const s = await setup(1000);
    const rows = (n: number) => ['email,name,ticket_type', ...Array.from({ length: n }, (_, i) => `u${i}@x.test,U${i},GA`)].join('\n');
    const over = await s.upload(s.owner, rows(1001));
    expect(over.statusCode).toBe(413);
    expect(over.json().error.code).toBe('payload_too_large');
    expect(await count('tickets')).toBe(0);
    const ok = await s.upload(s.owner, rows(1000));
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().imported).toBe(1000);
  });
});
