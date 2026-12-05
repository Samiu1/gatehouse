import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { readFilePart, registerMultipart } from '../http/multipart.js';
import { loadAccess, loadVisibleEvent } from '../services/access.js';
import { CoverCache, detectImage, publicCoverMeta, saveCover } from '../services/covers.js';

type EventParams = { orgId: string; eventId: string };

/** CV3: 5 MB. */
export const COVER_MAX_BYTES = 5_242_880;

/** True when If-None-Match names this ETag (weak or strong) or is `*`. */
function matches(header: string | string[] | undefined, etag: string): boolean {
  if (typeof header !== 'string') return false;
  return header.split(',').some((t) => {
    const tag = t.trim().replace(/^W\//, '');
    return tag === etag || tag === '*';
  });
}

export async function coverRoutes(app: FastifyInstance): Promise<void> {
  await registerMultipart(app, COVER_MAX_BYTES);

  /** CV1-CV3, AD9: 401, 404 (hidden or unknown event), 413/400 file, 400 type, 409 cancelled. */
  app.put<{ Params: EventParams }>('/orgs/:orgId/events/:eventId/cover', async (req) => {
    const access = await loadAccess(app.pool, req.params.orgId, requireUser(req).id);
    const event = await loadVisibleEvent(app.pool, access, req.params.eventId);
    const bytes = await readFilePart(req, COVER_MAX_BYTES);
    const mime = detectImage(bytes);
    await saveCover(app.pool, event.id, mime, bytes);
    return { cover_url: `/api/events/${event.id}/cover` };
  });

  const cache = new CoverCache(app.pool);

  /**
   * CV4, D92: public, published events only; served with the detected type and
   * nosniff. Revalidation by ETag answers 304 without reading the bytes;
   * otherwise they come from the in-memory cache when unchanged.
   */
  app.get<{ Params: { eventId: string } }>('/events/:eventId/cover', async (req, reply) => {
    const notFound = () => new AppError('not_found', 'Not found');
    const meta = await publicCoverMeta(app.pool, req.params.eventId);
    if (!meta) throw notFound();
    reply
      .header('etag', meta.etag)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'")
      .header('cache-control', 'no-cache');
    if (matches(req.headers['if-none-match'], meta.etag)) return reply.status(304).send();
    const bytes = await cache.get(req.params.eventId, meta.etag);
    if (!bytes) throw notFound();
    return reply.type(meta.mime).send(bytes);
  });
}
