import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { closeTestPool, makeApp, resetDb, testPool } from '../helpers/app.js';
import { caller, seedPublishedEvent, setStatus } from '../helpers/events.js';
import { bearer, type TestUser } from '../helpers/fixtures.js';
import { BOUNDARY, MULTIPART_TYPE, multipart } from '../helpers/multipart.js';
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

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('rest-of-jpeg')]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

async function setup() {
  const s = await seedPublishedEvent(() => app);
  const url = `${s.base}/${s.event.id}/cover`;
  const upload = (user: TestUser | undefined, content: Buffer, opts: { filename?: string; type?: string; field?: string } = {}) =>
    app.inject({
      method: 'PUT',
      url,
      headers: { ...(user ? bearer(user) : {}), 'content-type': MULTIPART_TYPE },
      payload: multipart([{ name: opts.field ?? 'file', filename: opts.filename ?? 'cover.png', type: opts.type ?? 'image/png', content }]),
    });
  const fetchCover = () => app.inject({ method: 'GET', url: `/api/events/${s.event.id}/cover` });
  return { ...s, url, upload, fetchCover };
}

describe('CV1 upload', () => {
  it('CV1/CV4: owner uploads a PNG; 200 {cover_url}; event shows cover_url; GET serves the bytes', async () => {
    const s = await setup();
    expect((await call('GET', `/api/events/${s.event.id}`, undefined)).json().event.cover_url).toBeNull();
    const res = await s.upload(s.owner, PNG);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ cover_url: `/api/events/${s.event.id}/cover` });
    expect((await call('GET', `/api/events/${s.event.id}`, undefined)).json().event.cover_url).toBe(res.json().cover_url);
    expect((await call('GET', `${s.base}/${s.event.id}`, s.owner)).json().event.cover_url).toBe(res.json().cover_url);
    const got = await s.fetchCover();
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.rawPayload.equals(PNG)).toBe(true);
  });

  it('CV1: staff can upload; a new upload replaces the old one (JPEG now)', async () => {
    const s = await setup();
    await s.upload(s.owner, PNG);
    const res = await s.upload(s.staff, JPEG, { filename: 'x.jpg', type: 'image/jpeg' });
    expect(res.statusCode).toBe(200);
    const got = await s.fetchCover();
    expect(got.headers['content-type']).toBe('image/jpeg');
    expect(got.rawPayload.equals(JPEG)).toBe(true);
    expect((await testPool().query('SELECT count(*)::int AS n FROM event_covers')).rows[0].n).toBe(1);
  });

  it('CV1: 401 without a token, 404 for outsiders, unknown events and hidden team events (AD9)', async () => {
    const s = await setup();
    expect((await s.upload(undefined, PNG)).statusCode).toBe(401);
    expect((await s.upload(s.outsider, PNG)).statusCode).toBe(404);
    const unknown = await app.inject({
      method: 'PUT', url: `${s.base}/AAAAAAAAAAAAAAAAAAAAAA/cover`,
      headers: { ...bearer(s.owner), 'content-type': MULTIPART_TYPE },
      payload: multipart([{ name: 'file', filename: 'c.png', content: PNG }]),
    });
    expect(unknown.statusCode).toBe(404);
    const music = await seedTeam(s.orgId, 'Music');
    const sports = await seedTeam(s.orgId, 'Sports');
    await joinTeam(sports, s.staff.id);
    await testPool().query('UPDATE events SET team_id = $2 WHERE id = $1', [s.event.id, music]);
    expect((await s.upload(s.staff, PNG)).statusCode).toBe(404);
  });

  it('CV1: 400 validation_error when the file field is missing or the body is not multipart', async () => {
    const s = await setup();
    const wrong = await s.upload(s.owner, PNG, { field: 'image' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.code).toBe('validation_error');
    const json = await call('PUT', s.url, s.owner, { file: 'x' });
    expect(json.statusCode).toBe(400);
    expect(json.json().error.code).toBe('validation_error');
  });

  it('CV1: a cancelled event is 409 event_cancelled; a bad file is still 400 first', async () => {
    const s = await setup();
    await setStatus(s.event.id, 'cancelled');
    const res = await s.upload(s.owner, PNG);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('event_cancelled');
    expect((await s.upload(s.owner, SVG)).statusCode).toBe(400);
  });
});

describe('CV2 content detection', () => {
  it('CV2: anything but PNG or JPEG magic bytes is 400 unsupported_media_type, whatever the name or type says', async () => {
    const s = await setup();
    for (const [content, filename, type] of [
      [SVG, 'cover.png', 'image/png'],
      [Buffer.from('GIF89a....'), 'cover.jpg', 'image/jpeg'],
      [Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'cover.png', 'image/png'],
      [Buffer.from([0xff, 0xd8]), 'cover.jpg', 'image/jpeg'],
      [Buffer.alloc(0), 'cover.png', 'image/png'],
      [Buffer.from('%PDF-1.7'), 'cover.png', 'image/png'],
    ] as const) {
      const res = await s.upload(s.owner, content as Buffer, { filename, type });
      expect(res.statusCode, String(content).slice(0, 20)).toBe(400);
      expect(res.json().error.code).toBe('unsupported_media_type');
    }
    expect((await s.fetchCover()).statusCode).toBe(404);
  });

  it('CV2: a PNG named .txt with a text type is still a PNG', async () => {
    const s = await setup();
    expect((await s.upload(s.owner, PNG, { filename: 'notes.txt', type: 'text/plain' })).statusCode).toBe(200);
    expect((await s.fetchCover()).headers['content-type']).toBe('image/png');
  });
});

describe('CV3 size', () => {
  it('CV3: exactly 5,242,880 bytes is accepted; one more is 413 payload_too_large', async () => {
    const s = await setup();
    const max = Buffer.alloc(5_242_880, 0x41);
    PNG.copy(max, 0, 0, 8);
    expect((await s.upload(s.owner, max)).statusCode).toBe(200);
    const over = Buffer.alloc(5_242_881, 0x41);
    PNG.copy(over, 0, 0, 8);
    const res = await s.upload(s.owner, over);
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('payload_too_large');
    expect((await s.fetchCover()).rawPayload.length).toBe(5_242_880);
  });
});

describe('CV4 public GET', () => {
  it('CV4: 404 JSON with no cover, for drafts, cancelled events, unknown or bad ids', async () => {
    const s = await setup();
    const none = await s.fetchCover();
    expect(none.statusCode).toBe(404);
    expect(none.json().error.code).toBe('not_found');
    await s.upload(s.owner, PNG);
    await setStatus(s.event.id, 'draft');
    expect((await s.fetchCover()).statusCode).toBe(404);
    await setStatus(s.event.id, 'cancelled');
    expect((await s.fetchCover()).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/events/AAAAAAAAAAAAAAAAAAAAAA/cover' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/events/bad%00id/cover' })).statusCode).toBe(404);
  });

  it('CV1: staff may upload a cover to a draft; it is served once published', async () => {
    const s = await setup();
    await setStatus(s.event.id, 'draft');
    expect((await s.upload(s.staff, JPEG)).statusCode).toBe(200);
    expect((await s.fetchCover()).statusCode).toBe(404);
    await setStatus(s.event.id, 'published');
    expect((await s.fetchCover()).headers['content-type']).toBe('image/jpeg');
  });
});

describe('Phase 9 review fixes', () => {
  it('CV4: ETag on GET; If-None-Match answers 304 with no body; a new upload changes the ETag', async () => {
    const s = await setup();
    await s.upload(s.owner, PNG);
    const first = await s.fetchCover();
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^"[^"]+"$/);
    const again = await app.inject({ method: 'GET', url: `/api/events/${s.event.id}/cover`, headers: { 'if-none-match': etag } });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
    await s.upload(s.owner, JPEG);
    const after = await app.inject({ method: 'GET', url: `/api/events/${s.event.id}/cover`, headers: { 'if-none-match': etag } });
    expect(after.statusCode).toBe(200);
    expect(after.headers.etag).not.toBe(etag);
    expect(after.rawPayload.equals(JPEG)).toBe(true);
  });

  it('CV4: repeat GETs of an unchanged cover are served from memory, not re-read from the database', async () => {
    const s = await setup();
    await s.upload(s.owner, PNG);
    await s.fetchCover();
    // Same updated_at and size, different bytes: only a cached copy can still return the original.
    await testPool().query(`UPDATE event_covers SET bytes = decode(repeat('00', octet_length(bytes)), 'hex')`);
    expect((await s.fetchCover()).rawPayload.equals(PNG)).toBe(true);
  });

  it('CV4: HEAD, Content-Length and CSP', async () => {
    const s = await setup();
    await s.upload(s.owner, JPEG);
    const get = await s.fetchCover();
    expect(get.headers['content-length']).toBe(String(JPEG.length));
    expect(get.headers['content-security-policy']).toBe("default-src 'none'");
    const head = await app.inject({ method: 'HEAD', url: `/api/events/${s.event.id}/cover` });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-type']).toBe('image/jpeg');
    expect(head.rawPayload.length).toBe(0);
  });

  it('CV1: a file part with no filename and an image type is still the file', async () => {
    const s = await setup();
    const res = await app.inject({
      method: 'PUT', url: s.url,
      headers: { ...bearer(s.owner), 'content-type': MULTIPART_TYPE },
      payload: Buffer.concat([
        Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"\r\nContent-Type: image/png\r\n\r\n`),
        PNG,
        Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
      ]),
    });
    expect(res.statusCode, res.body).toBe(200);
  });

  it('CV1: cover_url appears on org list, public list, PATCH and publish responses', async () => {
    const s = await setup();
    const url = (await s.upload(s.owner, PNG)).json().cover_url;
    const orgList = await call('GET', s.base, s.owner);
    expect(orgList.json().items.find((e: { id: string }) => e.id === s.event.id).cover_url).toBe(url);
    const pub = await call('GET', '/api/events', undefined);
    expect(pub.json().items.find((e: { id: string }) => e.id === s.event.id).cover_url).toBe(url);
    const patched = await call('PATCH', `${s.base}/${s.event.id}`, s.owner, { title: 'New' });
    expect(patched.json().event.cover_url).toBe(url);
    await setStatus(s.event.id, 'draft');
    const published = await call('POST', `${s.base}/${s.event.id}/publish`, s.owner);
    expect(published.json().event.cover_url).toBe(url);
  });

  it('CV1: concurrent uploads leave exactly one cover, equal to one of them', async () => {
    const s = await setup();
    const bodies = Array.from({ length: 8 }, (_, i) => Buffer.concat([PNG, Buffer.from(`-${i}`)]));
    const results = await Promise.all(bodies.map((b) => s.upload(s.owner, b)));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect((await testPool().query('SELECT count(*)::int AS n FROM event_covers')).rows[0].n).toBe(1);
    const served = (await s.fetchCover()).rawPayload;
    expect(bodies.some((b) => b.equals(served))).toBe(true);
  });
});
