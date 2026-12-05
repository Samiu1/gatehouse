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

export interface CoverMeta {
  mime: string;
  etag: string;
}

/**
 * CV4, D92: type and version of a published event's cover, without the bytes.
 * The ETag is the upload time in microseconds plus the size, so it changes on
 * every replacement.
 */
export async function publicCoverMeta(pool: Pool, eventId: unknown): Promise<CoverMeta | null> {
  if (!isId(eventId)) return null;
  const { rows } = await pool.query<CoverMeta>(
    `SELECT c.mime, '"' || (extract(epoch FROM c.updated_at) * 1000000)::bigint || '-' || octet_length(c.bytes) || '"' AS etag
       FROM event_covers c JOIN events e ON e.id = c.event_id
      WHERE c.event_id = $1 AND e.status = 'published'`,
    [eventId],
  );
  return rows[0] ?? null;
}

/** The bytes of exactly this version, or null if it was replaced meanwhile. */
async function coverBytes(pool: Pool, eventId: string, etag: string): Promise<Buffer | null> {
  const { rows } = await pool.query<{ bytes: Buffer }>(
    `SELECT bytes FROM event_covers
      WHERE event_id = $1
        AND '"' || (extract(epoch FROM updated_at) * 1000000)::bigint || '-' || octet_length(bytes) || '"' = $2`,
    [eventId, etag],
  );
  return rows[0]?.bytes ?? null;
}

/**
 * D92: recently served cover versions kept in memory (least recently used
 * first out, at most maxBytes in total), and one database read per version
 * however many requests ask for it at once. Keyed by ETag, so a replaced
 * cover is never served stale.
 */
export class CoverCache {
  private readonly entries = new Map<string, { etag: string; bytes: Buffer }>();
  private readonly loading = new Map<string, Promise<Buffer | null>>();
  private size = 0;

  constructor(private readonly pool: Pool, private readonly maxBytes = 64 * 1024 * 1024) {}

  async get(eventId: string, etag: string): Promise<Buffer | null> {
    const hit = this.entries.get(eventId);
    if (hit?.etag === etag) {
      this.entries.delete(eventId);
      this.entries.set(eventId, hit);
      return hit.bytes;
    }
    const key = `${eventId} ${etag}`;
    let load = this.loading.get(key);
    if (!load) {
      load = coverBytes(this.pool, eventId, etag).finally(() => this.loading.delete(key));
      this.loading.set(key, load);
    }
    const bytes = await load;
    if (bytes) this.put(eventId, etag, bytes);
    return bytes;
  }

  private put(eventId: string, etag: string, bytes: Buffer): void {
    const old = this.entries.get(eventId);
    if (old) {
      this.size -= old.bytes.length;
      this.entries.delete(eventId);
    }
    if (bytes.length > this.maxBytes) return;
    this.entries.set(eventId, { etag, bytes });
    this.size += bytes.length;
    for (const [id, e] of this.entries) {
      if (this.size <= this.maxBytes) break;
      this.entries.delete(id);
      this.size -= e.bytes.length;
    }
  }
}
