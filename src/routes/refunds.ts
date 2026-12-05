import type { FastifyInstance } from 'fastify';
import { withTx, type Pool, type Tx } from '../db/pool.js';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeLedgerEntry, serializeOrder, serializeRefund } from '../http/serializers.js';
import { assertKnownFields, readBody } from '../http/validate.js';
import { isId } from '../ids.js';
import { canSeeEvent, isOwner, leadsEvent, loadAccess, type Access } from '../services/access.js';
import { hashRequest, requireIdempotencyKey, withIdempotency } from '../services/idempotency.js';
import { ledgerSummary, listLedger } from '../services/ledger.js';
import { findOrder, type OrderRow } from '../services/orderQueries.js';
import { refundTickets, validateRefundTickets } from '../services/refunds.js';

const REFUND_SCOPE = 'refund.create';
const MAX_TICKETS = 1000;
const notFound = () => new AppError('not_found', 'Not found');
const bad = (message: string) => new AppError('validation_error', message);

/** R1, AD9, AD11: event visible (404), then owner or event lead (403). Run again under the event lock (D67). */
async function assertMayRefund(db: Pool | Tx, a: Access, eventId: string): Promise<void> {
  const { rows } = await db.query<{ team_id: string | null }>('SELECT team_id FROM events WHERE id = $1', [eventId]);
  const teamId = rows[0]?.team_id ?? null;
  if (!canSeeEvent(a, teamId)) throw notFound();
  if (!isOwner(a) && !leadsEvent(a, teamId)) throw new AppError('forbidden', 'Only the owner or the event lead can refund');
}

/** R1: the order must be in this org, else 404. */
async function loadRefundableOrder(app: FastifyInstance, a: Access, orderId: unknown): Promise<OrderRow> {
  const order = isId(orderId) ? await findOrder(app.pool, orderId) : null;
  if (!order || order.org_id !== a.orgId) throw notFound();
  await assertMayRefund(app.pool, a, order.event_id);
  return order;
}

/** R5: a non-empty array of distinct strings. Ownership by the order is checked against the database. */
function readTicketIds(body: Record<string, unknown>): string[] {
  assertKnownFields(body, ['ticket_ids']);
  const ids = body.ticket_ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_TICKETS) {
    throw bad(`ticket_ids must be an array of 1 to ${MAX_TICKETS} ticket ids`);
  }
  if (ids.some((id) => typeof id !== 'string')) throw bad('ticket_ids must be strings');
  if (new Set(ids).size !== ids.length) throw bad('ticket_ids must not repeat');
  return ids as string[];
}

export async function refundRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.post<{ Params: { orgId: string; orderId: string } }>('/orgs/:orgId/orders/:orderId/refunds', async (req, reply) => {
    const user = requireUser(req);
    const a = await loadAccess(app.pool, req.params.orgId, user.id);
    const order = await loadRefundableOrder(app, a, req.params.orderId);
    const ticketIds = readTicketIds(readBody(req));
    const key = requireIdempotencyKey(req.headers['idempotency-key']);
    const hash = hashRequest({ order_id: order.id, ticket_ids: [...ticketIds].sort() });
    const result = await withTx(app.pool, (tx) =>
      withIdempotency(
        tx,
        { userId: user.id, scope: REFUND_SCOPE, key, hash },
        async () => {
          const done = await refundTickets(tx, order, ticketIds, async () =>
            assertMayRefund(tx, await loadAccess(tx, a.orgId, user.id), order.event_id),
          app.config.orderHoldSeconds,
          );
          const body = JSON.stringify({ refund: serializeRefund(done.refund), order: serializeOrder(done.order) });
          return { status: 201, body };
        },
        () => validateRefundTickets(tx, order.id, ticketIds),
      ),
    );
    return reply.status(result.status).type('application/json; charset=utf-8').send(result.body);
  });

  app.get<{ Params: { orgId: string }; Querystring: { limit?: string; cursor?: string } }>(
    '/orgs/:orgId/ledger',
    async (req) => {
      const a = await loadAccess(app.pool, req.params.orgId, requireUser(req).id);
      if (!isOwner(a) && a.led.length === 0) throw new AppError('forbidden', 'Only owners and team leads can view the ledger');
      const ledTeams = isOwner(a) ? null : a.led;
      const scope = `ledger:${a.orgId}:${a.userId}`;
      const limit = parseLimit(req.query.limit);
      const after = decodeCursor(secret, scope, req.query.cursor);
      const [rows, summary] = await Promise.all([
        listLedger(app.pool, a.orgId, ledTeams, limit, after),
        ledgerSummary(app.pool, a.orgId, ledTeams),
      ]);
      return { ...buildPage(rows, limit, secret, scope, serializeLedgerEntry), summary };
    },
  );
}
