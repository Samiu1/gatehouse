import sjson from 'secure-json-parse';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

/** JSON body limit (C6, D5). Larger bodies get 413 payload_too_large. */
export const JSON_BODY_LIMIT = 1_048_576;

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the body parser instead of throwing, so guards run first (D2). */
    bodyParseError?: 'invalid_json' | 'unsupported_content_type';
  }
}

/**
 * Body parsers never throw on bad input. They record the problem and the
 * handler raises 400 via readBody() after auth, 404 and 403 checks.
 */
export function installBodyParsers(app: FastifyInstance): void {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: JSON_BODY_LIMIT },
    (req, body, done) => {
      const text = body as string;
      if (text.trim() === '') return done(null, {});
      try {
        done(null, sjson.parse(text, undefined, { protoAction: 'remove', constructorAction: 'remove' }));
      } catch {
        req.bodyParseError = 'invalid_json';
        done(null, undefined);
      }
    },
  );
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: JSON_BODY_LIMIT }, (req, _b, done) => {
    req.bodyParseError = 'unsupported_content_type';
    done(null, undefined);
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Call inside handlers after guards. Missing body counts as {}. */
export function readBody(req: FastifyRequest): Record<string, unknown> {
  if (req.bodyParseError === 'invalid_json') {
    throw new AppError('validation_error', 'Malformed JSON body');
  }
  if (req.bodyParseError === 'unsupported_content_type') {
    throw new AppError('validation_error', 'Content-Type must be application/json');
  }
  const body = req.body ?? {};
  if (!isPlainObject(body)) {
    throw new AppError('validation_error', 'Request body must be a JSON object');
  }
  return body;
}

/** D33: any body field the route does not define is a 400, not silently ignored. */
export function assertKnownFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new AppError('validation_error', `Unknown field: ${key.slice(0, 100)}`);
    }
  }
}

/** Unicode code points, so emoji count as one character. Cheap bound for huge strings. */
export function charCount(value: string): number {
  return [...value].length;
}

/** Type check only: any string, no length rule. */
export function requireStringField(body: Record<string, unknown>, field: string): string {
  const raw = body[field];
  if (typeof raw !== 'string') throw new AppError('validation_error', `${field} must be a string`);
  return raw;
}

interface StringRule {
  min: number;
  max: number;
  trim?: boolean;
  /** Only for values that never reach a text column (passwords). */
  allowNul?: boolean;
}

/** Strict JSON integer within [min, max]: no floats, numeric strings or booleans (T2). */
export function requireInt(body: Record<string, unknown>, field: string, min: number, max: number): number {
  const v = body[field];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new AppError('validation_error', `${field} must be an integer from ${min} to ${max}`);
  }
  return v;
}

/** Required string field with a length range (D6). Trims when asked. */
export function requireString(body: Record<string, unknown>, field: string, rule: StringRule): string {
  const raw = body[field];
  if (typeof raw !== 'string') throw new AppError('validation_error', `${field} must be a string`);
  // A code point is at most 2 UTF-16 units: reject very long input before counting.
  if (raw.length > rule.max * 2 + 64) {
    throw new AppError('validation_error', `${field} must be at most ${rule.max} characters`);
  }
  if (!rule.allowNul && raw.includes('\0')) {
    throw new AppError('validation_error', `${field} must not contain NUL characters`);
  }
  const value = rule.trim ? raw.trim() : raw;
  const n = charCount(value);
  if (n < rule.min || n > rule.max) {
    throw new AppError('validation_error', `${field} must be ${rule.min} to ${rule.max} characters`);
  }
  return value;
}

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const EMAIL_MAX = 254;

/** Trimmed email, up to 254 characters, basic local@domain.tld shape (D6). */
export function requireEmail(body: Record<string, unknown>, field = 'email'): string {
  const value = requireString(body, field, { min: 3, max: EMAIL_MAX, trim: true });
  if (!EMAIL_PATTERN.test(value)) throw new AppError('validation_error', `${field} is not a valid email`);
  return value;
}
