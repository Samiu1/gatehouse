import type { FastifyInstance, FastifyRequest } from 'fastify';
import { withTx } from '../db/pool.js';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { serializeOrder, serializeTicket } from '../http/serializers.js';
import { assertKnownFields, readBody, requireInt } from '../http/validate.js';
import { isId } from '../ids.js';
import {
  findReplay,
  hashRequest,
  requireIdempotencyKey,
  withIdempotency,
  type StoredResponse,
} from '../services/idempotency.js';
import { createOrder, mergeLines, validateLines, type OrderLine } from '../services/orders.js';
import { promoteWaiting } from '../services/waitlist.js';
import {
  cancelOrder,
  DECLINE_CARD,
  loadOrderFor,
  orderWithTickets,
  payOrder,
  SUCCESS_CARD,
} from '../services/payments.js';

const MAX_LINES = 100;
const MAX_LINE_QUANTITY = 1_000_000;
const ORDER_SCOPE = 'order.create';

const bad = (message: string) => new AppError('validation_error', message);

/** O3: shape checks only. Membership in the event is checked against the database. */
function readLines(body: Record<string, unknown>): OrderLine[] {
  assertKnownFields(body, ['items']);
  const { items } = body;
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_LINES) {
    throw bad(`items must be an array of 1 to ${MAX_LINES} lines`);
  }
  return items.map((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad('Each item must be an object');
    const item = raw as Record<string, unknown>;
    assertKnownFields(item, ['ticket_type_id', 'quantity']);
    if (!isId(item.ticket_type_id)) throw bad('ticket_type_id must belong to this event');
    return { ticket_type_id: item.ticket_type_id, quantity: requireInt(item, 'quantity', 1, MAX_LINE_QUANTITY) };
  });
}

async function isPublished(app: FastifyInstance, eventId: unknown): Promise<boolean> {
  if (!isId(eventId)) return false;
  const { rowCount } = await app.pool.query(`SELECT 1 FROM events WHERE id = $1 AND status = 'published'`, [eventId]);
  return rowCount === 1;
}

/** Parse body and key; for an unpublished event any parse failure is just the 404. */
function parseRequest(req: FastifyRequest, eventId: string) {
  const lines = mergeLines(readLines(readBody(req)));
  const key = requireIdempotencyKey(req.headers['idempotency-key']);
  const hash = hashRequest({ event_id: eventId, items: lines.map((l) => [l.ticket_type_id, l.quantity]) });
  return { lines, key, hash };
}

function tryParseRequest(req: FastifyRequest, eventId: unknown) {
  if (!isId(eventId)) return null;
  try {
    return parseRequest(req, eventId);
  } catch {
    return null;
  }
}

export async function orderRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { eventId: string } }>('/events/:eventId/orders', async (req, reply) => {
    const user = requireUser(req);
    const { eventId } = req.params;
    const send = (r: StoredResponse) => reply.status(r.status).type('application/json; charset=utf-8').send(r.body);
    if (!(await isPublished(app, eventId))) {
      // I2 before O2: a finished request replays even if the event has since been cancelled.
      const parsed = tryParseRequest(req, eventId);
      const replay = parsed && (await findReplay(app.pool, { userId: user.id, scope: ORDER_SCOPE, ...parsed }));
      if (replay) return send(replay);
      throw new AppError('not_found', 'Not found');
    }
    const { lines, key, hash } = parseRequest(req, eventId as string);
    // W6: commit waitlist promotions first, so they stand even if this order is then sold_out.
    const ticketTypeIds = lines.map((l) => l.ticket_type_id);
    await promoteWaiting(app.pool, app.config.orderHoldSeconds, { skipLocked: false, ticketTypeIds });
    const result = await withTx(app.pool, (tx) =>
      withIdempotency(
        tx,
        { userId: user.id, scope: ORDER_SCOPE, key, hash },
        async () => {
          const { order, tickets } = await createOrder(tx, {
            eventId, buyer: user, lines, holdSeconds: app.config.orderHoldSeconds,
          });
          const body = JSON.stringify({ order: serializeOrder(order), tickets: tickets.map(serializeTicket) });
          return { status: 201, body };
        },
        () => validateLines(tx, eventId, lines),
      ),
    );
    return send(result);
  });

  app.get<{ Params: { orderId: string } }>('/orders/:orderId', async (req) => {
    const order = await loadOrderFor(app.pool, req.params.orderId, requireUser(req).id, 'view');
    const full = await orderWithTickets(app.pool, order);
    return { order: serializeOrder(full.order), tickets: full.tickets.map(serializeTicket) };
  });

  app.post<{ Params: { orderId: string } }>('/orders/:orderId/pay', async (req) => {
    const user = requireUser(req);
    const order = await loadOrderFor(app.pool, req.params.orderId, user.id, 'act');
    const card = readCard(readBody(req));
    const paid = await payOrder(app.pool, order, user, card);
    return { order: serializeOrder(paid.order), tickets: paid.tickets.map(serializeTicket) };
  });

  app.post<{ Params: { orderId: string } }>('/orders/:orderId/cancel', async (req) => {
    const order = await loadOrderFor(app.pool, req.params.orderId, requireUser(req).id, 'act');
    assertKnownFields(readBody(req), []);
    return { order: serializeOrder(await cancelOrder(app.pool, order, app.config.orderHoldSeconds)) };
  });
}

/** P1, D50: any value other than the two mock cards, including a missing one, is invalid_card. */
function readCard(body: Record<string, unknown>): string {
  assertKnownFields(body, ['card_number']);
  const card = body.card_number;
  if (card !== SUCCESS_CARD && card !== DECLINE_CARD) throw new AppError('invalid_card', 'Card number is invalid');
  return card;
}
