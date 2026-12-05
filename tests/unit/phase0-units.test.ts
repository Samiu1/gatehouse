import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../../src/config.js';
import { buildPage, decodeCursor, encodeCursor, parseLimit } from '../../src/http/pagination.js';
import { isoOrNull } from '../../src/http/serializers.js';
import { isId, newId } from '../../src/ids.js';

const SECRET = 'unit-test-secret-0123456789';
const BASE = { DATABASE_URL: 'postgres://a:b@h/d', CURSOR_SECRET: SECRET };

describe('C4 config', () => {
  it('C4: defaults match compose (8080, 600 s hold, base 2 s, no allowed hosts)', () => {
    const c = loadConfig(BASE);
    expect(c).toMatchObject({
      port: 8080, orderHoldSeconds: 600, webhookRetryBaseSeconds: 2, webhookAllowedHosts: [],
    });
  });

  it('C4: no hardcoded credentials: DATABASE_URL and CURSOR_SECRET are required', () => {
    expect(() => loadConfig({ CURSOR_SECRET: SECRET })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: 'x' })).toThrow(/CURSOR_SECRET/);
    expect(() => loadConfig({ ...BASE, CURSOR_SECRET: 'short' })).toThrow(/CURSOR_SECRET/);
  });

  it('C4: WEBHOOK_ALLOWED_HOSTS is a trimmed, lowercased list', () => {
    const c = loadConfig({ ...BASE, WEBHOOK_ALLOWED_HOSTS: ' Hooks.Local , b.test,' });
    expect(c.webhookAllowedHosts).toEqual(['hooks.local', 'b.test']);
  });

  it('C4: bad numeric env fails fast', () => {
    expect(() => loadConfig({ ...BASE, ORDER_HOLD_SECONDS: 'ten' })).toThrow(/ORDER_HOLD_SECONDS/);
  });
});

describe('C4/H6 webhook retry base and compose overrides', () => {
  it('H6: WEBHOOK_RETRY_BASE_SECONDS accepts 0 and fractions; rejects negatives and junk', () => {
    expect(loadConfig({ ...BASE, WEBHOOK_RETRY_BASE_SECONDS: '0.5' }).webhookRetryBaseSeconds).toBe(0.5);
    expect(loadConfig({ ...BASE, WEBHOOK_RETRY_BASE_SECONDS: '0' }).webhookRetryBaseSeconds).toBe(0);
    expect(loadConfig({ ...BASE, WEBHOOK_RETRY_BASE_SECONDS: ' 3 ' }).webhookRetryBaseSeconds).toBe(3);
    expect(loadConfig(BASE).webhookRetryBaseSeconds).toBe(2);
    for (const bad of ['-1', 'abc', 'Infinity', '1e999', '0x10']) {
      expect(() => loadConfig({ ...BASE, WEBHOOK_RETRY_BASE_SECONDS: bad }), bad).toThrow(/WEBHOOK_RETRY_BASE_SECONDS/);
    }
  });

  it('C4: compose lets the environment override tunables, with the same defaults', () => {
    const compose = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8');
    expect(compose).toContain('ORDER_HOLD_SECONDS: "${ORDER_HOLD_SECONDS:-600}"');
    expect(compose).toContain('WEBHOOK_RETRY_BASE_SECONDS: "${WEBHOOK_RETRY_BASE_SECONDS:-2}"');
    expect(compose).toContain('WEBHOOK_ALLOWED_HOSTS: "${WEBHOOK_ALLOWED_HOSTS:-}"');
  });
});

describe('C7 timestamps', () => {
  it('C7: timestamps serialize with a trailing Z', () => {
    expect(isoOrNull(new Date('2027-03-14T12:00:00-04:00'))).toBe('2027-03-14T16:00:00.000Z');
    expect(isoOrNull(null)).toBeNull();
  });
});

describe('C8 ids', () => {
  it('C8: ids are opaque 22-char base64url and unique', () => {
    const a = newId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newId()).not.toBe(a);
  });

  it('C8: malformed ids are rejected', () => {
    for (const bad of ['', '1', "x' OR 1=1 --", 'a'.repeat(23), '../../etc/passwd', 42, null]) {
      expect(isId(bad)).toBe(false);
    }
    expect(isId(newId())).toBe(true);
  });
});

describe('C9 pagination', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as { code?: string; status?: number }).status;
    }
    return 'no-throw';
  };

  it('C9: limit defaults to 50 and clamps above 100', () => {
    expect(parseLimit(undefined)).toBe(50);
    expect(parseLimit('1')).toBe(1);
    expect(parseLimit('100')).toBe(100);
    expect(parseLimit('101')).toBe(100);
    expect(parseLimit('99999999999999999999')).toBe(100);
  });

  it('C9: limit under 1 or non-integer is 400', () => {
    for (const bad of ['0', '-1', '1.5', 'abc', '', ' 5', ['1', '2']]) {
      expect(code(() => parseLimit(bad))).toBe(400);
    }
  });

  it('C9: cursor round-trips within its scope', () => {
    const row = { created_at: new Date('2026-12-05T15:00:00.123Z'), seq: 42 };
    const c = encodeCursor(SECRET, 'org_orders:abc', row);
    expect(decodeCursor(SECRET, 'org_orders:abc', c)).toEqual({ createdAt: row.created_at, seq: 42 });
    expect(decodeCursor(SECRET, 'org_orders:abc', undefined)).toBeNull();
  });

  it('C9: forged, tampered or other-endpoint cursors are 400', () => {
    const row = { created_at: new Date(), seq: 1 };
    const c = encodeCursor(SECRET, 'org_orders:abc', row);
    const [payload, mac] = c.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ s: 'org_orders:abc', t: new Date().toISOString(), q: 999 }),
    ).toString('base64url');
    for (const bad of [
      `${forgedPayload}.${mac}`,
      `${payload}.${mac}x`,
      encodeCursor('another-secret-0123456789', 'org_orders:abc', row),
      'garbage',
      '',
      `${c}.extra`,
    ]) {
      expect(code(() => decodeCursor(SECRET, 'org_orders:abc', bad))).toBe(400);
    }
    expect(code(() => decodeCursor(SECRET, 'org_orders:other', c))).toBe(400);
    expect(code(() => decodeCursor(SECRET, 'me_orders:abc', c))).toBe(400);
  });

  it('C9: buildPage returns {items, next_cursor} and null at the end', () => {
    const rows = [1, 2, 3].map((seq) => ({ created_at: new Date(seq * 1000), seq }));
    const first = buildPage(rows, 2, SECRET, 's', (r) => r.seq);
    expect(first.items).toEqual([1, 2]);
    expect(decodeCursor(SECRET, 's', first.next_cursor)).toEqual({ createdAt: new Date(2000), seq: 2 });
    const last = buildPage(rows.slice(0, 2), 2, SECRET, 's', (r) => r.seq);
    expect(last).toEqual({ items: [1, 2], next_cursor: null });
    expect(buildPage([], 50, SECRET, 's', (r) => r)).toEqual({ items: [], next_cursor: null });
  });
});
