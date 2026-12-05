import type { FastifyInstance } from 'fastify';
import { withTx } from '../db/pool.js';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { serializeOrder, serializeTicket } from '../http/serializers.js';
import { assertKnownFields, readBody, requireInt } from '../http/validate.js';
import { isId } from '../ids.js';
import { hashRequest, requireIdempotencyKey, withIdempotency } from '../services/idempotency.js';
import { createOrder, mergeLines, type OrderLine } from '../services/orders.js';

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

async function assertPublished(app: FastifyInstance, eventId: unknown): Promise<string> {
  if (!isId(eventId)) throw new AppError('not_found', 'Not found');
  const { rowCount } = await app.pool.query(`SELECT 1 FROM events WHERE id = $1 AND status = 'published'`, [eventId]);
  if (!rowCount) throw new AppError('not_found', 'Not found');
  return eventId;
}

export async function orderRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { eventId: string } }>('/events/:eventId/orders', async (req, reply) => {
    const user = requireUser(req);
    const eventId = await assertPublished(app, req.params.eventId);
    const lines = mergeLines(readLines(readBody(req)));
    const key = requireIdempotencyKey(req.headers['idempotency-key']);
    const hash = hashRequest({ event_id: eventId, items: lines.map((l) => [l.ticket_type_id, l.quantity]) });
    const result = await withTx(app.pool, (tx) =>
      withIdempotency(tx, { userId: user.id, scope: ORDER_SCOPE, key, hash }, async () => {
        const { order, tickets } = await createOrder(tx, {
          eventId, buyer: user, lines, holdSeconds: app.config.orderHoldSeconds,
        });
        const body = JSON.stringify({ order: serializeOrder(order), tickets: tickets.map(serializeTicket) });
        return { status: 201, body };
      }),
    );
    reply.status(result.status).type('application/json; charset=utf-8').send(result.body);
  });
}
