import type { FastifyInstance } from 'fastify';
import { withTx } from '../db/pool.js';
import { requireUser } from '../http/auth.js';
import { assertKnownFields, readBody } from '../http/validate.js';
import { joinWaitlist, leaveWaitlist, promoteForUser, waitlistPosition } from '../services/waitlist.js';

type Params = { eventId: string; ttId: string };
const PATH = '/events/:eventId/ticket-types/:ttId/waitlist';

/** W1-W3: buyer-facing; teams never apply (Addendum A rule 9). */
export async function waitlistRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: Params }>(PATH, async (req, reply) => {
    const user = requireUser(req);
    const position = await withTx(app.pool, (tx) =>
      joinWaitlist(
        tx,
        { eventId: req.params.eventId, ttId: req.params.ttId, userId: user.id, holdSeconds: app.config.orderHoldSeconds },
        () => assertKnownFields(readBody(req), []),
      ),
    );
    reply.status(201);
    return { position };
  });

  app.delete<{ Params: Params }>(PATH, async (req, reply) => {
    const user = requireUser(req);
    await withTx(app.pool, (tx) =>
      leaveWaitlist(tx, req.params.eventId, req.params.ttId, user.id, () => assertKnownFields(readBody(req), [])),
    );
    reply.status(204).send();
  });

  app.get<{ Params: Params }>(`${PATH}/me`, async (req) => {
    const user = requireUser(req);
    await promoteForUser(app.pool, user.id, app.config.orderHoldSeconds);
    const position = await withTx(app.pool, (tx) => waitlistPosition(tx, req.params.eventId, req.params.ttId, user.id));
    return { position };
  });
}
