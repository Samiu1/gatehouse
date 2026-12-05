import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../http/auth.js';
import { csvLine } from '../http/csv.js';
import { AppError } from '../http/errors.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeAttendee, serializeTicket } from '../http/serializers.js';
import { assertKnownFields, readBody } from '../http/validate.js';
import { loadAccess, loadVisibleEvent } from '../services/access.js';
import { checkIn, exportRows, listAttendees } from '../services/attendees.js';

type EventParams = { orgId: string; eventId: string };
type Query = { limit?: string; cursor?: string; q?: unknown };

const CODE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const Q_MAX = 200;
const CSV_HEADER = ['ticket_id', 'email', 'name', 'ticket_type', 'status', 'checked_in_at'];
const bad = (message: string) => new AppError('validation_error', message);

/** 401, then 404 for non-members and for events the caller cannot see (AD9). Owners and staff both pass. */
async function guardEvent(app: FastifyInstance, req: FastifyRequest<{ Params: EventParams }>): Promise<string> {
  const a = await loadAccess(app.pool, req.params.orgId, requireUser(req).id);
  return (await loadVisibleEvent(app.pool, a, req.params.eventId)).id;
}

/** K1: `code` is a non-empty string (400). One that cannot be a ticket code is just unknown (404, K3). */
function readCode(body: Record<string, unknown>): string {
  assertKnownFields(body, ['code']);
  const { code } = body;
  if (typeof code !== 'string' || code.length === 0) throw bad('code must be a non-empty string');
  if (!CODE_PATTERN.test(code)) throw new AppError('not_found', 'Not found');
  return code;
}

/** AT2: optional, one value, at most Q_MAX characters, no NUL. Empty means no filter. */
function readQ(raw: unknown): string | null {
  if (raw === undefined || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > Q_MAX || raw.includes('\u0000')) {
    throw bad(`q must be one string of at most ${Q_MAX} characters`);
  }
  return raw;
}

export async function attendeeRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;
  const base = '/orgs/:orgId/events/:eventId';

  app.post<{ Params: EventParams }>(`${base}/check-in`, async (req) => {
    const eventId = await guardEvent(app, req);
    const code = readCode(readBody(req));
    return { ticket: serializeTicket(await checkIn(app.pool, eventId, code)) };
  });

  app.get<{ Params: EventParams; Querystring: Query }>(`${base}/attendees`, async (req) => {
    const eventId = await guardEvent(app, req);
    const q = readQ(req.query.q);
    const scope = `attendees:${eventId}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listAttendees(app.pool, eventId, q, limit, after);
    return buildPage(rows, limit, secret, scope, serializeAttendee);
  });

  app.get<{ Params: EventParams }>(`${base}/attendees.csv`, async (req, reply) => {
    const eventId = await guardEvent(app, req);
    const rows = await exportRows(app.pool, eventId);
    const body = [
      csvLine(CSV_HEADER),
      ...rows.map((r) =>
        csvLine([r.id, r.holder_email, r.holder_name, r.ticket_type, r.status, r.checked_in_at?.toISOString() ?? null]),
      ),
    ].join('');
    return reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="attendees.csv"')
      .send(body);
  });
}
