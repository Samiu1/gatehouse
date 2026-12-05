import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { readFilePart, registerMultipart } from '../http/multipart.js';
import { loadAccess, loadVisibleEvent } from '../services/access.js';
import { detectImage, publicCover, saveCover } from '../services/covers.js';

type EventParams = { orgId: string; eventId: string };

/** CV3: 5 MB. */
export const COVER_MAX_BYTES = 5_242_880;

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

  /** CV4: public, published events only; served with the detected type and nosniff. */
  app.get<{ Params: { eventId: string } }>('/events/:eventId/cover', async (req, reply) => {
    const cover = await publicCover(app.pool, req.params.eventId);
    if (!cover) throw new AppError('not_found', 'Not found');
    return reply
      .type(cover.mime)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'")
      .header('cache-control', 'no-cache')
      .send(cover.bytes);
  });
}
