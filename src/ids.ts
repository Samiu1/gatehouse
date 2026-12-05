import { randomBytes } from 'node:crypto';

const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** Opaque random id: 16 bytes, base64url (22 chars). */
export function newId(): string {
  return randomBytes(16).toString('base64url');
}

/** Malformed path ids short-circuit to 404 without touching the DB (C8). */
export function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}
