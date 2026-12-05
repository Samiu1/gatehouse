import { randomBytes } from 'node:crypto';

const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/**
 * Opaque random id: 16 bytes, base64url (22 chars). Never starts with '-', so
 * an id in a CSV export is not read as a formula and needs no escaping (D77).
 */
export function newId(): string {
  for (;;) {
    const id = randomBytes(16).toString('base64url');
    if (id[0] !== '-') return id;
  }
}

/** Malformed path ids short-circuit to 404 without touching the DB (C8). */
export function isId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}
