import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { newId } from '../../src/ids.js';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent } from '../helpers/events.js';
import { bearer, seedUser, type TestUser } from '../helpers/fixtures.js';
import { joinTeam, seedTeam } from '../helpers/teams.js';

let app: FastifyInstance;
const call = caller(() => app);
const GOOD = '4242424242424242';

beforeAll(async () => {
  app = await makeApp();
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await closeTestPool();
});

/** Published event (GA, VIP) and a paid order of 2 GA for a buyer. */
async function setup() {
  const s = await seedPublishedEvent(() => app, [
    { name: 'GA', price_cents: 2500, quantity: 50 },
    { name: 'VIP', price_cents: 5000, quantity: 10 },
  ]);
  const buyer = await seedUser(`Buyer-${newId()}@Example.com`);
  const res = await app.inject({
    method: 'POST', url: `/api/events/${s.event.id}/orders`,
    headers: { ...bearer(buyer), 'content-type': 'application/json', 'idempotency-key': 'k1' },
    payload: JSON.stringify({ items: [{ ticket_type_id: s.tts[0]!.id, quantity: 2 }] }),
  });
  const orderId = res.json().order.id;
  const paid = await call('POST', `/api/orders/${orderId}/pay`, buyer, { card_number: GOOD });
  const tickets = paid.json().tickets as { id: string; code: string }[];
  const base = `/api/orgs/${s.orgId}/events/${s.event.id}`;
  const checkIn = (u: TestUser | undefined, body: unknown) => call('POST', `${base}/check-in`, u, body);
  return { ...s, buyer, orderId, tickets, base, checkIn };
}

/** A comp ticket inserted directly with chosen holder details. */
async function comp(eventId: string, ttId: string, name: string, email: string, status = 'valid') {
  const id = newId();
  await testPool().query(
    `INSERT INTO tickets (id, event_id, order_id, ticket_type_id, holder_email, holder_email_lower, holder_name,
                          price_cents, code, status, checked_in_at)
     VALUES ($1, $2, NULL, $3, $4, lower($4), $5, 0, $6, $7, CASE WHEN $7 = 'checked_in' THEN now() END)`,
    [id, eventId, ttId, email, name, `code-${newId()}`, status],
  );
  return id;
}

/** Minimal RFC 4180 parser for assertions. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

describe('K1-K3 check-in', () => {
  it('K1: owner and staff check in a valid ticket: 200 {ticket} checked_in with checked_in_at', async () => {
    const s = await setup();
    const res = await s.checkIn(s.staff, { code: s.tickets[0]!.code });
    expect(res.statusCode, res.body).toBe(200);
    expect(Object.keys(res.json())).toEqual(['ticket']);
    const t = res.json().ticket;
    expect(t).toMatchObject({ id: s.tickets[0]!.id, status: 'checked_in', event_id: s.event.id });
    expect(t.checked_in_at).toMatch(/Z$/);
    expect((await s.checkIn(s.owner, { code: s.tickets[1]!.code })).statusCode).toBe(200);
  });

  it('K2: a second check-in is 409 already_checked_in; two at once give exactly one 200', async () => {
    const s = await setup();
    await s.checkIn(s.owner, { code: s.tickets[0]!.code });
    const again = await s.checkIn(s.owner, { code: s.tickets[0]!.code });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('already_checked_in');
    const race = await Promise.all(Array.from({ length: 8 }, () => s.checkIn(s.staff, { code: s.tickets[1]!.code })));
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
  });

  it('K3: void ticket 409 ticket_void; unknown code, malformed code or another event\'s ticket 404', async () => {
    const s = await setup();
    await app.inject({
      method: 'POST', url: `/api/orgs/${s.orgId}/orders/${s.orderId}/refunds`,
      headers: { ...bearer(s.owner), 'content-type': 'application/json', 'idempotency-key': 'r' },
      payload: JSON.stringify({ ticket_ids: [s.tickets[0]!.id] }),
    });
    const voided = await s.checkIn(s.owner, { code: s.tickets[0]!.code });
    expect(voided.statusCode).toBe(409);
    expect(voided.json().error.code).toBe('ticket_void');
    const other = await setup();
    for (const code of ['nope', other.tickets[0]!.code, 'a\u0000b', 'x'.repeat(5000)]) {
      const res = await s.checkIn(s.owner, { code });
      expect(res.statusCode, code.slice(0, 10)).toBe(404);
      expect(res.json().error.code).toBe('not_found');
    }
  });

  it('K1: precedence: 401, outsider 404, other org event 404, bad bodies 400', async () => {
    const s = await setup();
    expect((await s.checkIn(undefined, { code: s.tickets[0]!.code })).statusCode).toBe(401);
    expect((await s.checkIn(s.outsider, { code: s.tickets[0]!.code })).statusCode).toBe(404);
    expect((await call('POST', `/api/orgs/${s.orgId}/events/nope/check-in`, s.owner, { code: 'x' })).statusCode).toBe(404);
    for (const body of [{}, { code: 5 }, { code: '' }, { code: 'x', extra: 1 }, '{bad']) {
      const res = await s.checkIn(s.owner, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await call('GET', `/api/orders/${s.orderId}`, s.buyer)).json().tickets.every((t: { status: string }) => t.status === 'valid')).toBe(true);
  });
});

describe('AT1-AT2 attendees', () => {
  it('AT1: owner and staff get a paginated list of every ticket with holder and status, without codes', async () => {
    const s = await setup();
    await comp(s.event.id, s.tts[1]!.id, 'Zed', 'zed@x.test', 'void');
    await comp(s.event.id, s.tts[1]!.id, 'Yan', 'yan@x.test', 'checked_in');
    const page1 = await call('GET', `${s.base}/attendees?limit=2`, s.staff);
    expect(page1.statusCode, page1.body).toBe(200);
    const body = page1.json();
    expect(Object.keys(body).sort()).toEqual(['items', 'next_cursor']);
    expect(body.items).toHaveLength(2);
    expect(Object.keys(body.items[0]).sort()).toEqual(
      ['checked_in_at', 'created_at', 'event_id', 'holder_email', 'holder_name', 'id', 'order_id', 'status', 'ticket_type_id'],
    );
    const page2 = (await call('GET', `${s.base}/attendees?limit=2&cursor=${encodeURIComponent(body.next_cursor)}`, s.owner)).json();
    const all = [...body.items, ...page2.items];
    expect(all.map((t: { status: string }) => t.status).sort()).toEqual(['checked_in', 'valid', 'valid', 'void']);
    expect(JSON.stringify(all)).not.toContain(s.tickets[0]!.code);
    expect(page2.next_cursor).toBeNull();
    expect((await call('GET', `${s.base}/attendees`, s.outsider)).statusCode).toBe(404);
    expect((await call('GET', `${s.base}/attendees`)).statusCode).toBe(401);
    expect((await call('GET', `${s.base}/attendees?limit=0`, s.owner)).statusCode).toBe(400);
  });

  it('AT2: ?q= is a case-insensitive substring of name or email; % and _ are literal', async () => {
    const s = await setup();
    // Fixed holder email: the buyer's random one could contain a search string by chance.
    await testPool().query(`UPDATE tickets SET holder_email = 'buyer@example.test', holder_email_lower = 'buyer@example.test'`);
    await comp(s.event.id, s.tts[1]!.id, 'Ada Lovelace', 'ada@math.test');
    await comp(s.event.id, s.tts[1]!.id, '100% Fan', 'fan@x.test');
    await comp(s.event.id, s.tts[1]!.id, 'Under_Score', 'u@x.test');
    await comp(s.event.id, s.tts[1]!.id, 'Plain', 'PLAIN@Shout.test');
    const names = async (q: string) =>
      (await call('GET', `${s.base}/attendees?q=${encodeURIComponent(q)}`, s.owner)).json().items
        .map((t: { holder_name: string }) => t.holder_name).sort();
    expect(await names('LOVE')).toEqual(['Ada Lovelace']);
    expect(await names('math.TEST')).toEqual(['Ada Lovelace']);
    expect(await names('shout')).toEqual(['Plain']);
    expect(await names('%')).toEqual(['100% Fan']);
    const underscore = (await call('GET', `${s.base}/attendees?q=_`, s.owner)).json().items as { holder_name: string; holder_email: string }[];
    expect(underscore.map((t) => t.holder_name)).toContain('Under_Score');
    for (const t of underscore) expect(`${t.holder_name} ${t.holder_email}`).toContain('_');
    expect(await names('r_S')).toEqual(['Under_Score']);
    expect(await names('\\')).toEqual([]);
    expect(await names('nobody')).toEqual([]);
    expect((await names('')).length).toBe(6);
    expect((await call('GET', `${s.base}/attendees?q=${'x'.repeat(1000)}`, s.owner)).statusCode).toBe(400);
    expect((await call('GET', `${s.base}/attendees?q=a%00b`, s.owner)).statusCode).toBe(400);
  });
});

describe('CX1-CX2 CSV export', () => {
  it('CX1: 200 text/csv with the exact header and every ticket in every status', async () => {
    const s = await setup();
    await s.checkIn(s.owner, { code: s.tickets[0]!.code });
    await comp(s.event.id, s.tts[1]!.id, 'Void Person', 'void@x.test', 'void');
    const res = await call('GET', `${s.base}/attendees.csv`, s.staff);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    const rows = parseCsv(res.body);
    expect(rows[0]).toEqual(['ticket_id', 'email', 'name', 'ticket_type', 'status', 'checked_in_at']);
    const data = rows.slice(1);
    expect(data).toHaveLength(3);
    const checked = data.find((r) => r[0] === s.tickets[0]!.id)!;
    expect(checked).toEqual([s.tickets[0]!.id, s.buyer.email, 'Test User', 'GA', 'checked_in', expect.stringMatching(/Z$/)]);
    expect(data.find((r) => r[2] === 'Void Person')).toEqual([expect.any(String), 'void@x.test', 'Void Person', 'VIP', 'void', '']);
    expect(res.body).not.toContain(s.tickets[0]!.code);
    expect((await call('GET', `${s.base}/attendees.csv`, s.outsider)).statusCode).toBe(404);
    expect((await call('GET', `${s.base}/attendees.csv`)).statusCode).toBe(401);
  });

  it('CX2: formula-like and awkward names are neutralised and quoted so Excel and Sheets read them as text', async () => {
    const s = await setup();
    const nasty = ['=HYPERLINK("http://x","y")', '+1+1', '-2+3', '@SUM(A1)', '\tTab', '\rCR', '  =lead', 'a,b', 'say "hi"', 'line\nbreak', 'Ünïcødé 😀'];
    for (const [i, name] of nasty.entries()) await comp(s.event.id, s.tts[1]!.id, name, `n${i}@x.test`);
    await comp(s.event.id, s.tts[1]!.id, 'Email', '=cmd@x.test');
    const res = await call('GET', `${s.base}/attendees.csv`, s.owner);
    const rows = parseCsv(res.body).slice(1);
    for (const r of rows) {
      for (const cell of r) expect(cell, JSON.stringify(cell)).not.toMatch(/^\s*[=+\-@\t\r\n]/);
      expect(r).toHaveLength(6);
    }
    const byEmail = new Map(rows.map((r) => [r[1], r[2]]));
    expect(byEmail.get('n0@x.test')).toBe(`'=HYPERLINK("http://x","y")`);
    expect(byEmail.get('n7@x.test')).toBe('a,b');
    expect(byEmail.get('n8@x.test')).toBe('say "hi"');
    expect(byEmail.get('n9@x.test')).toBe('line\nbreak');
    expect(byEmail.get('n10@x.test')).toBe('Ünïcødé 😀');
    expect(rows.some((r) => r[1] === `'=cmd@x.test`)).toBe(true);
    const ids = (await testPool().query('SELECT id FROM tickets')).rows.map((r) => r.id);
    expect(rows.map((r) => r[0]).sort()).toEqual(ids.sort());
  });
});

describe('AD9/AD10 check-in, attendees and export follow team visibility', () => {
  it('AD9: staff in another team get 404 on check-in, attendees and CSV for a hidden event', async () => {
    const s = await setup();
    const music = await seedTeam(s.orgId, 'Music');
    const sports = await seedTeam(s.orgId, 'Sports');
    await joinTeam(sports, s.staff.id);
    await testPool().query('UPDATE events SET team_id = $2 WHERE id = $1', [s.event.id, music]);
    expect((await s.checkIn(s.staff, { code: s.tickets[0]!.code })).statusCode).toBe(404);
    expect((await call('GET', `${s.base}/attendees`, s.staff)).statusCode).toBe(404);
    expect((await call('GET', `${s.base}/attendees.csv`, s.staff)).statusCode).toBe(404);
    await joinTeam(music, s.staff.id);
    expect((await s.checkIn(s.staff, { code: s.tickets[0]!.code })).statusCode).toBe(200);
  });
});

describe('Phase 7 review: injection after separators, streaming export, more coverage', () => {
  it('CX2: a formula after a ; or tab inside a cell is neutralised too (Excel in ;-separator locales)', async () => {
    const s = await setup();
    await comp(s.event.id, s.tts[1]!.id, "x;=cmd|'/C calc'!A0;", 'semi@x.test');
    await comp(s.event.id, s.tts[1]!.id, 'a; +1', 'semi2@x.test');
    await comp(s.event.id, s.tts[1]!.id, 'tab\t@SUM(1)', 'tab@x.test');
    const res = await call('GET', `${s.base}/attendees.csv`, s.owner);
    for (const piece of res.body.split(/[;\t]/).slice(1)) expect(piece, JSON.stringify(piece)).not.toMatch(/^\s*[=+\-@]/);
    const rows = parseCsv(res.body).slice(1);
    expect(rows.find((r) => r[1] === 'semi@x.test')![2]).toBe("x;'=cmd|'/C calc'!A0;");
  });

  it('CX1: raw bytes: exact header line, CRLF endings, no BOM, attachment disposition', async () => {
    const s = await setup();
    const res = await call('GET', `${s.base}/attendees.csv`, s.owner);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename="attendees.csv"');
    expect(res.rawPayload[0]).toBe('t'.charCodeAt(0));
    expect(res.body.startsWith('ticket_id,email,name,ticket_type,status,checked_in_at\r\n')).toBe(true);
    expect(res.body.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    expect(res.body.endsWith('\r\n')).toBe(true);
    expect(res.body.split('\r\n').filter(Boolean)).toHaveLength(3);
  });

  it('CX1: a large export holds every ticket exactly once, oldest first', async () => {
    const s = await setup();
    await testPool().query(
      `INSERT INTO tickets (id, event_id, order_id, ticket_type_id, holder_email, holder_email_lower, holder_name, price_cents, code)
       SELECT 'bulk' || lpad(g::text, 18, '0'), $1, NULL, $2, 'b' || g || '@x.test', 'b' || g || '@x.test', 'B' || g, 0, 'c' || g
         FROM generate_series(1, 2500) g`,
      [s.event.id, s.tts[1]!.id],
    );
    const res = await call('GET', `${s.base}/attendees.csv`, s.owner);
    const ids = parseCsv(res.body).slice(1).map((r) => r[0]);
    expect(ids).toHaveLength(2502);
    expect(new Set(ids).size).toBe(2502);
    const expected = (await testPool().query('SELECT id FROM tickets WHERE event_id = $1 ORDER BY created_at, seq', [s.event.id])).rows.map((r) => r.id);
    expect(ids).toEqual(expected);
  });

  it('K1-K3: check-in racing a refund of the same ticket: exactly one wins; a cancelled event\'s tickets are ticket_void', async () => {
    for (let i = 0; i < 5; i++) {
      await resetDb();
      const s = await setup();
      const [checkin, refund] = await Promise.all([
        s.checkIn(s.staff, { code: s.tickets[0]!.code }),
        app.inject({
          method: 'POST', url: `/api/orgs/${s.orgId}/orders/${s.orderId}/refunds`,
          headers: { ...bearer(s.owner), 'content-type': 'application/json', 'idempotency-key': `r${i}` },
          payload: JSON.stringify({ ticket_ids: [s.tickets[0]!.id] }),
        }),
      ]);
      const pair = [checkin.statusCode, refund.statusCode];
      expect([[200, 409], [409, 201]]).toContainEqual(pair);
      if (pair[0] === 409) expect(checkin.json().error.code).toBe('ticket_void');
      else expect(refund.json().error.code).toBe('ticket_checked_in');
    }
    const s = await setup();
    const [checkin, cancel] = await Promise.all([
      s.checkIn(s.staff, { code: s.tickets[1]!.code }),
      call('POST', `${s.base}/cancel`, s.owner),
    ]);
    expect(cancel.statusCode).toBe(200);
    expect([200, 409]).toContain(checkin.statusCode);
    const after = await s.checkIn(s.staff, { code: s.tickets[0]!.code });
    expect(after.statusCode).toBe(409);
    expect(after.json().error.code).toBe('ticket_void');
  });

  it('AT1/AT2: q with a cursor walks pages without gaps; foreign cursor, repeated params 400; empty list; limit clamps to 100', async () => {
    const s = await setup();
    for (let i = 0; i < 5; i++) await comp(s.event.id, s.tts[1]!.id, `Match ${i}`, `m${i}@x.test`);
    await comp(s.event.id, s.tts[1]!.id, 'Other', 'o@x.test');
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url = `${s.base}/attendees?q=match&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = (await call('GET', url, s.owner)).json();
      seen.push(...page.items.map((t: { holder_name: string }) => t.holder_name));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toEqual(['Match 0', 'Match 1', 'Match 2', 'Match 3', 'Match 4']);
    const other = await setup();
    const foreign = (await call('GET', `${other.base}/attendees?limit=1`, other.owner)).json().next_cursor;
    expect((await call('GET', `${s.base}/attendees?cursor=${encodeURIComponent(foreign)}`, s.owner)).statusCode).toBe(400);
    for (const qs of ['q=a&q=b', 'limit=1&limit=2', 'cursor=a&cursor=b']) {
      expect((await call('GET', `${s.base}/attendees?${qs}`, s.owner)).statusCode, qs).toBe(400);
    }
    const draft = (await call('POST', `/api/orgs/${s.orgId}/events`, s.owner, {
      title: 'Empty', timezone: 'UTC', starts_at_local: '2027-01-01T10:00', ends_at_local: '2027-01-01T12:00',
    })).json().event;
    expect((await call('GET', `/api/orgs/${s.orgId}/events/${draft.id}/attendees`, s.owner)).json()).toEqual({ items: [], next_cursor: null });
    await testPool().query(
      `INSERT INTO tickets (id, event_id, order_id, ticket_type_id, holder_email, holder_email_lower, holder_name, price_cents, code)
       SELECT 'many' || lpad(g::text, 18, '0'), $1, NULL, $2, 'x@x.test', 'x@x.test', 'X', 0, 'mc' || g FROM generate_series(1, 120) g`,
      [s.event.id, s.tts[1]!.id],
    );
    expect((await call('GET', `${s.base}/attendees?limit=500`, s.owner)).json().items).toHaveLength(100);
  });

  it('AD9: the owner (even in a team) and staff in no team see a team event\'s attendees and CSV', async () => {
    const s = await setup();
    const music = await seedTeam(s.orgId, 'Music');
    const sports = await seedTeam(s.orgId, 'Sports');
    await joinTeam(sports, s.owner.id);
    await testPool().query('UPDATE events SET team_id = $2 WHERE id = $1', [s.event.id, music]);
    for (const u of [s.owner, s.staff]) {
      expect((await call('GET', `${s.base}/attendees`, u)).statusCode).toBe(200);
      expect((await call('GET', `${s.base}/attendees.csv`, u)).statusCode).toBe(200);
    }
  });
});
