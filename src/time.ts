import { DateTime, IANAZone } from 'luxon';
import { AppError } from './http/errors.js';

/** D13: wall-clock time with optional seconds, no offset. */
const LOCAL_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
/** D41: an explicit UTC designator is required. */
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|\+00:00)$/;
/** Years outside this range are typos and some break the database driver. */
const MIN_YEAR = 1900;

/** E2: an IANA name. Fixed-offset strings such as "+05:00" are not names. */
export function isIanaZone(zone: string): boolean {
  return /^[A-Za-z]/.test(zone) && zone.length <= 64 && IANAZone.isValidZone(zone);
}

/** Calendar check in UTC, where every real date and time exists. Rejects Feb 30 and 24:00. */
function parseWallClock(value: string): DateTime | null {
  const dt = DateTime.fromISO(value, { zone: 'utc' });
  const exact = dt.isValid && dt.toFormat("yyyy-MM-dd'T'HH:mm") === value.slice(0, 16);
  return exact && dt.year >= MIN_YEAR ? dt : null;
}

/**
 * E3-E5: convert a wall-clock time in a zone to UTC. A time skipped by DST is
 * 400 invalid_local_time; a repeated time resolves to the earlier instant.
 */
export function localToUtc(local: unknown, zone: string, field: string): Date {
  const wall = typeof local === 'string' && LOCAL_PATTERN.test(local) ? parseWallClock(local) : null;
  if (!wall) throw new AppError('validation_error', `${field} must be a local time like 2027-03-14T10:00`);
  const zoned = DateTime.fromISO(local as string, { zone });
  const fmt = "yyyy-MM-dd'T'HH:mm:ss";
  if (zoned.toFormat(fmt) !== wall.toFormat(fmt)) {
    throw new AppError('invalid_local_time', `${field} does not exist in ${zone}`);
  }
  return new Date(Math.min(...zoned.getPossibleOffsets().map((d) => d.toMillis())));
}

/** T3: a UTC timestamp such as 2027-01-01T00:00:00Z. */
export function parseUtcTimestamp(value: unknown, field: string): Date {
  const dt = typeof value === 'string' && UTC_PATTERN.test(value) ? parseWallClock(value.slice(0, 16)) : null;
  const parsed = dt ? DateTime.fromISO(value as string, { zone: 'utc' }) : null;
  // Seconds of 60 or more are the only invalid values left after the wall-clock check.
  if (!parsed?.isValid) throw new AppError('validation_error', `${field} must be a UTC timestamp`);
  return parsed.toJSDate();
}
