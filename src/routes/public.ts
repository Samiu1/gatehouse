import type { FastifyInstance } from 'fastify';
import { AppError } from '../http/errors.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeEvent, serializeTicketType } from '../http/serializers.js';
import { isId } from '../ids.js';
import { getEvent, listPublishedEvents } from '../services/events.js';
import { listTicketTypes } from '../services/ticketTypes.js';

/** Anything else cannot be a stored slug (M2), so it matches no org. */
const SLUG_PATTERN = /^[a-z0-9-]{3,40}$/;

type Query = { limit?: string; cursor?: string; org?: unknown };

/** E11, E12: no auth. Only published events are visible. */
export async function publicRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.get<{ Querystring: Query }>('/events', async (req) => {
    const { org } = req.query;
    if (org !== undefined && typeof org !== 'string') {
      throw new AppError('validation_error', 'org must be given once');
    }
    const scope = org === undefined ? 'public-events' : `public-events:${org}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    if (org !== undefined && !SLUG_PATTERN.test(org)) return { items: [], next_cursor: null };
    const rows = await listPublishedEvents(app.pool, org ?? null, limit, after);
    return buildPage(rows, limit, secret, scope, serializeEvent);
  });

  app.get<{ Params: { eventId: string } }>('/events/:eventId', async (req) => {
    const { eventId } = req.params;
    const event = isId(eventId) ? await getEvent(app.pool, eventId) : null;
    if (event?.status !== 'published') throw new AppError('not_found', 'Not found');
    const ticketTypes = await listTicketTypes(app.pool, event.id);
    return { event: serializeEvent(event), ticket_types: ticketTypes.map(serializeTicketType) };
  });
}
