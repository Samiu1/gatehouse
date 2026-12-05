import type { Pool } from '../db/pool.js';
import { withTx } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { isId } from '../ids.js';

export type CoverMime = 'image/png' | 'image/jpeg';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/** CV2: the type comes from the first bytes only, never the filename or Content-Type. */
export function detectImage(bytes: Buffer): CoverMime {
  if (bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return 'image/png';
  if (bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) return 'image/jpeg';
  throw new AppError('unsupported_media_type', 'Cover must be a PNG or JPEG image');
}

/**
 * CV1: replace the cover. The event row is locked FOR NO KEY UPDATE first
 * (global order: event first; event cancel takes FOR UPDATE, so a cover never
 * lands on an event that is being cancelled; orders' KEY SHARE is not blocked).
 * Cancelled events are 409, like any other event edit.
 */
export async function saveCover(pool: Pool, eventId: string, mime: CoverMime, bytes: Buffer): Promise<void> {
  await withTx(pool, async (tx) => {
    const ev = await tx.query<{ status: string }>('SELECT status FROM events WHERE id = $1 FOR NO KEY UPDATE', [eventId]);
    if (ev.rows[0]?.status === 'cancelled') throw new AppError('event_cancelled', 'Event is cancelled');
    await tx.query(
      `INSERT INTO event_covers (event_id, mime, bytes) VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO UPDATE SET mime = EXCLUDED.mime, bytes = EXCLUDED.bytes, updated_at = now()`,
      [eventId, mime, bytes],
    );
    await tx.query('UPDATE events SET has_cover = true WHERE id = $1 AND NOT has_cover', [eventId]);
  });
}

/** CV4: the cover of a published event, or null (404). */
export async function publicCover(pool: Pool, eventId: unknown): Promise<{ mime: string; bytes: Buffer } | null> {
  if (!isId(eventId)) return null;
  const { rows } = await pool.query<{ mime: string; bytes: Buffer }>(
    `SELECT c.mime, c.bytes FROM event_covers c JOIN events e ON e.id = c.event_id
      WHERE c.event_id = $1 AND e.status = 'published'`,
    [eventId],
  );
  return rows[0] ?? null;
}
