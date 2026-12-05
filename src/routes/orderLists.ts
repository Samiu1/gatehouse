import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http/auth.js';
import { loadMembership } from '../http/guards.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeOrder, serializeTicket } from '../http/serializers.js';
import { listHeldTickets, listOrders } from '../services/orderQueries.js';

type Query = { limit?: string; cursor?: string };

/** V3: paginated order and ticket lists. */
export async function orderListRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.get<{ Querystring: Query }>('/me/orders', async (req) => {
    const user = requireUser(req);
    const scope = `me-orders:${user.id}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listOrders(app.pool, { column: 'user_id', value: user.id }, limit, after);
    return buildPage(rows, limit, secret, scope, (o) => serializeOrder(o));
  });

  app.get<{ Querystring: Query }>('/me/tickets', async (req) => {
    const user = requireUser(req);
    const scope = `me-tickets:${user.id}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listHeldTickets(app.pool, user.email_lower, limit, after);
    return buildPage(rows, limit, secret, scope, serializeTicket);
  });

  app.get<{ Params: { orgId: string }; Querystring: Query }>('/orgs/:orgId/orders', async (req) => {
    const m = await loadMembership(app.pool, req.params.orgId, requireUser(req).id);
    const scope = `org-orders:${m.orgId}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listOrders(app.pool, { column: 'org_id', value: m.orgId }, limit, after);
    return buildPage(rows, limit, secret, scope, (o) => serializeOrder(o));
  });
}
