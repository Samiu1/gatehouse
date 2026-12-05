import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from './errors.js';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;
const MAX_CURSOR_LENGTH = 1024;

export interface Cursor {
  createdAt: Date;
  seq: number;
}

export interface KeysetRow {
  created_at: Date;
  seq: number;
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

function bad(message: string): AppError {
  return new AppError('validation_error', message);
}

/** C9: default 50, above 100 clamps to 100, below 1 or non-integer is 400. */
export function parseLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw bad('limit must be a positive integer');
  const n = Number(raw);
  if (n < 1) throw bad('limit must be at least 1');
  return Math.min(n, MAX_LIMIT);
}

function sign(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

/** Cursor = base64url(JSON{s,t,q}) + "." + HMAC. Scope binds it to one endpoint and parent ids. */
export function encodeCursor(secret: string, scope: string, row: KeysetRow): string {
  const payload = Buffer.from(
    JSON.stringify({ s: scope, t: row.created_at.toISOString(), q: row.seq }),
  ).toString('base64url');
  return `${payload}.${sign(secret, payload)}`;
}

/** Returns null when no cursor is given. Forged, malformed or other-scope cursors are 400. */
export function decodeCursor(secret: string, scope: string, raw: unknown): Cursor | null {
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || raw.length > MAX_CURSOR_LENGTH) throw bad('Invalid cursor');
  const [payload, mac, extra] = raw.split('.');
  if (!payload || !mac || extra !== undefined) throw bad('Invalid cursor');
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    throw bad('Invalid cursor');
  }
  let data: { s?: unknown; t?: unknown; q?: unknown };
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw bad('Invalid cursor');
  }
  const createdAt = new Date(String(data.t));
  if (data.s !== scope || Number.isNaN(createdAt.getTime()) || !Number.isSafeInteger(data.q)) {
    throw bad('Invalid cursor');
  }
  return { createdAt, seq: data.q as number };
}

/** rows must be fetched with LIMIT limit + 1, ordered by (created_at, seq). */
export function buildPage<R extends KeysetRow, T>(
  rows: R[],
  limit: number,
  secret: string,
  scope: string,
  serialize: (row: R) => T,
): Page<T> {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  return {
    items: pageRows.map(serialize),
    next_cursor: hasMore && last ? encodeCursor(secret, scope, last) : null,
  };
}
