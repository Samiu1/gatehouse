import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { assertTicketTypeInEvent } from '../http/guards.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeEvent, serializeTicketType } from '../http/serializers.js';
import { assertKnownFields, readBody } from '../http/validate.js';
import { createEvent, getEvent, listOrgEvents, publishEvent, updateEvent } from '../services/events.js';
import {
  assertMayAssignTeam,
  assertMayMoveEvent,
  isOwner,
  loadAccess,
  loadVisibleEvent,
} from '../services/access.js';
import { cancelEvent } from '../services/eventCancel.js';
import { createTicketType, listTicketTypes, updateTicketType } from '../services/ticketTypes.js';
import {
  EVENT_KEYS,
  eventCreate,
  eventPatch,
  readTeamId,
  TICKET_TYPE_KEYS,
  ticketTypeCreate,
  ticketTypePatch,
} from './eventInput.js';

type OrgParams = { orgId: string };
type EventParams = OrgParams & { eventId: string };
type TicketTypeParams = EventParams & { ttId: string };
type Query = { limit?: string; cursor?: string };

/** 401, then 404 for non-members. Owners and staff may do everything in this file (team rules aside). */
function guardOrg(app: FastifyInstance, req: FastifyRequest<{ Params: OrgParams }>) {
  return loadAccess(app.pool, req.params.orgId, requireUser(req).id);
}

/** AD9: events the caller cannot see are 404, exactly like missing ones. */
async function guardEvent(app: FastifyInstance, req: FastifyRequest<{ Params: EventParams }>) {
  const a = await guardOrg(app, req);
  const event = await loadVisibleEvent(app.pool, a, req.params.eventId);
  return { a, eventId: event.id };
}

export async function eventRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.post<{ Params: OrgParams }>('/orgs/:orgId/events', async (req, reply) => {
    const a = await guardOrg(app, req);
    const body = readBody(req);
    assertKnownFields(body, EVENT_KEYS);
    const fields = eventCreate(body);
    const teamId = readTeamId(body) ?? null;
    const event = await createEvent(app.pool, a.orgId, fields, {
      id: teamId,
      authorize: () => assertMayAssignTeam(a, teamId),
    });
    reply.status(201);
    return { event: serializeEvent(event) };
  });

  app.get<{ Params: OrgParams; Querystring: Query }>('/orgs/:orgId/events', async (req) => {
    const a = await guardOrg(app, req);
    const scope = `events:${a.orgId}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listOrgEvents(app.pool, a, limit, after);
    return buildPage(rows, limit, secret, scope, serializeEvent);
  });

  app.get<{ Params: EventParams }>('/orgs/:orgId/events/:eventId', async (req) => {
    const { eventId } = await guardEvent(app, req);
    const event = await getEvent(app.pool, eventId);
    const ticketTypes = await listTicketTypes(app.pool, eventId);
    return { event: serializeEvent(event), ticket_types: ticketTypes.map(serializeTicketType) };
  });

  app.patch<{ Params: EventParams }>('/orgs/:orgId/events/:eventId', async (req) => {
    const { a, eventId } = await guardEvent(app, req);
    const body = readBody(req);
    assertKnownFields(body, EVENT_KEYS);
    const patch = eventPatch(body);
    const to = readTeamId(body);
    const move =
      to === undefined
        ? undefined
        : { to, authorize: (from: string | null, next: string | null) => assertMayMoveEvent(a, from, next) };
    return { event: serializeEvent(await updateEvent(app.pool, a.orgId, eventId, patch, move)) };
  });

  app.post<{ Params: EventParams }>('/orgs/:orgId/events/:eventId/publish', async (req) => {
    const { eventId } = await guardEvent(app, req);
    assertKnownFields(readBody(req), []);
    return { event: serializeEvent(await publishEvent(app.pool, eventId)) };
  });

  /** X3: owner only (leads too get 403); hidden events 404 first (AD9). */
  app.post<{ Params: EventParams }>('/orgs/:orgId/events/:eventId/cancel', async (req) => {
    const { a, eventId } = await guardEvent(app, req);
    if (!isOwner(a)) throw new AppError('forbidden', 'Only an owner can cancel an event');
    assertKnownFields(readBody(req), []);
    // D67: the role is read again once the event is locked; a demoted owner gets 403.
    const event = await cancelEvent(app.pool, a.orgId, eventId, async (tx) => {
      if (!isOwner(await loadAccess(tx, a.orgId, a.userId))) throw new AppError('forbidden', 'Only an owner can cancel an event');
    });
    return { event: serializeEvent(event) };
  });

  app.post<{ Params: EventParams }>('/orgs/:orgId/events/:eventId/ticket-types', async (req, reply) => {
    const { eventId } = await guardEvent(app, req);
    const body = readBody(req);
    assertKnownFields(body, TICKET_TYPE_KEYS);
    const ticketType = await createTicketType(app.pool, eventId, ticketTypeCreate(body));
    reply.status(201);
    return { ticket_type: serializeTicketType(ticketType) };
  });

  app.patch<{ Params: TicketTypeParams }>('/orgs/:orgId/events/:eventId/ticket-types/:ttId', async (req) => {
    const { eventId } = await guardEvent(app, req);
    const ttId = await assertTicketTypeInEvent(app.pool, eventId, req.params.ttId);
    const body = readBody(req);
    assertKnownFields(body, TICKET_TYPE_KEYS);
    const ticketType = await updateTicketType(app.pool, eventId, ttId, ticketTypePatch(body));
    return { ticket_type: serializeTicketType(ticketType) };
  });
}
