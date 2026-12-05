import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http/auth.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeOrder, serializeTicket } from '../http/serializers.js';
import { loadAccess } from '../services/access.js';
import { listHeldTickets, listOrgOrders, listUserOrders } from '../services/orderQueries.js';
import { promoteForUser } from '../services/waitlist.js';

type Query = { limit?: string; cursor?: string };

/** V3: paginated order and ticket lists. */
export async function orderListRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.get<{ Querystring: Query }>('/me/orders', async (req) => {
    const user = requireUser(req);
    // W4 (D74): promote the lists the caller is on, so a released unit shows up without waiting for the sweeper.
    await promoteForUser(app.pool, user.id, app.config.orderHoldSeconds);
    const scope = `me-orders:${user.id}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listUserOrders(app.pool, user.id, limit, after);
    return buildPage(rows, limit, secret, scope, (o) => serializeOrder(o));
  });

  app.get<{ Querystring: Query }>('/me/tickets', async (req) => {
    const user = requireUser(req);
    await promoteForUser(app.pool, user.id, app.config.orderHoldSeconds);
    const scope = `me-tickets:${user.id}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listHeldTickets(app.pool, user.email_lower, limit, after);
    return buildPage(rows, limit, secret, scope, serializeTicket);
  });

  app.get<{ Params: { orgId: string }; Querystring: Query }>('/orgs/:orgId/orders', async (req) => {
    const a = await loadAccess(app.pool, req.params.orgId, requireUser(req).id);
    const scope = `org-orders:${a.orgId}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listOrgOrders(app.pool, a, limit, after);
    return buildPage(rows, limit, secret, scope, (o) => serializeOrder(o));
  });
}
