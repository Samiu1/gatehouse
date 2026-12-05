import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../http/auth.js';
import { assertEventInOrg, assertTicketTypeInEvent, loadMembership } from '../http/guards.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeEvent, serializeTicketType } from '../http/serializers.js';
import { assertKnownFields, readBody } from '../http/validate.js';
import { createEvent, getEvent, listOrgEvents, publishEvent, updateEvent } from '../services/events.js';
import { createTicketType, listTicketTypes, updateTicketType } from '../services/ticketTypes.js';
import {
  EVENT_KEYS,
  eventCreate,
  eventPatch,
  TICKET_TYPE_KEYS,
  ticketTypeCreate,
  ticketTypePatch,
} from './eventInput.js';

type OrgParams = { orgId: string };
type EventParams = OrgParams & { eventId: string };
type TicketTypeParams = EventParams & { ttId: string };
type Query = { limit?: string; cursor?: string };

/** 401, then 404 for non-members. Owners and staff may do everything in this file. */
function guardOrg(app: FastifyInstance, req: FastifyRequest<{ Params: OrgParams }>) {
  return loadMembership(app.pool, req.params.orgId, requireUser(req).id);
}

async function guardEvent(app: FastifyInstance, req: FastifyRequest<{ Params: EventParams }>) {
  const m = await guardOrg(app, req);
  return assertEventInOrg(app.pool, m.orgId, req.params.eventId);
}

export async function eventRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.post<{ Params: OrgParams }>('/orgs/:orgId/events', async (req, reply) => {
    const m = await guardOrg(app, req);
    const body = readBody(req);
    assertKnownFields(body, EVENT_KEYS);
    const event = await createEvent(app.pool, m.orgId, eventCreate(body));
    reply.status(201);
    return { event: serializeEvent(event) };
  });

  app.get<{ Params: OrgParams; Querystring: Query }>('/orgs/:orgId/events', async (req) => {
    const m = await guardOrg(app, req);
    const scope = `events:${m.orgId}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listOrgEvents(app.pool, m.orgId, limit, after);
    return buildPage(rows, limit, secret, scope, serializeEvent);
  });

  app.get<{ Params: EventParams }>('/orgs/:orgId/events/:eventId', async (req) => {
    const eventId = await guardEvent(app, req);
    const event = await getEvent(app.pool, eventId);
    const ticketTypes = await listTicketTypes(app.pool, eventId);
    return { event: serializeEvent(event), ticket_types: ticketTypes.map(serializeTicketType) };
  });

  app.patch<{ Params: EventParams }>('/orgs/:orgId/events/:eventId', async (req) => {
    const eventId = await guardEvent(app, req);
    const body = readBody(req);
    assertKnownFields(body, EVENT_KEYS);
    return { event: serializeEvent(await updateEvent(app.pool, eventId, eventPatch(body))) };
  });

  app.post<{ Params: EventParams }>('/orgs/:orgId/events/:eventId/publish', async (req) => {
    const eventId = await guardEvent(app, req);
    assertKnownFields(readBody(req), []);
    return { event: serializeEvent(await publishEvent(app.pool, eventId)) };
  });

  app.post<{ Params: EventParams }>('/orgs/:orgId/events/:eventId/ticket-types', async (req, reply) => {
    const eventId = await guardEvent(app, req);
    const body = readBody(req);
    assertKnownFields(body, TICKET_TYPE_KEYS);
    const ticketType = await createTicketType(app.pool, eventId, ticketTypeCreate(body));
    reply.status(201);
    return { ticket_type: serializeTicketType(ticketType) };
  });

  app.patch<{ Params: TicketTypeParams }>('/orgs/:orgId/events/:eventId/ticket-types/:ttId', async (req) => {
    const eventId = await guardEvent(app, req);
    const ttId = await assertTicketTypeInEvent(app.pool, eventId, req.params.ttId);
    const body = readBody(req);
    assertKnownFields(body, TICKET_TYPE_KEYS);
    const ticketType = await updateTicketType(app.pool, eventId, ttId, ticketTypePatch(body));
    return { ticket_type: serializeTicketType(ticketType) };
  });
}
