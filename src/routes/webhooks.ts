import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeDelivery, serializeWebhook } from '../http/serializers.js';
import { assertKnownFields, readBody } from '../http/validate.js';
import { isId } from '../ids.js';
import { isOwner, loadAccess, type Access } from '../services/access.js';
import { checkWebhookUrl } from '../services/ssrf.js';
import {
  createWebhook,
  deleteWebhook,
  EVENT_TYPES,
  findWebhook,
  listDeliveries,
  listWebhooks,
  type WebhookRow,
} from '../services/webhooks.js';

type OrgParams = { orgId: string };
type HookParams = OrgParams & { webhookId: string };
type Query = { limit?: string; cursor?: string };

const URL_MAX = 2048;
const bad = (message: string) => new AppError('validation_error', message);
const forbidden = () => new AppError('forbidden', 'Only owners and team leads can manage webhooks');
const notFound = () => new AppError('not_found', 'Not found');

/** AD12: owners manage all webhooks; leads manage their own; other staff get 403. */
const isLead = (a: Access) => !isOwner(a) && a.led.length > 0;

function access(app: FastifyInstance, req: FastifyRequest<{ Params: OrgParams }>): Promise<Access> {
  return loadAccess(app.pool, req.params.orgId, requireUser(req).id);
}

/** H1, AD12: in this org (404); owner or its creator; a lead asking about someone else's gets 404; other staff 403. */
async function loadHook(app: FastifyInstance, a: Access, id: unknown): Promise<WebhookRow> {
  const hook = isId(id) ? await findWebhook(app.pool, a.orgId, id) : null;
  if (!hook) throw notFound();
  if (isOwner(a)) return hook;
  if (!isLead(a)) throw forbidden();
  if (hook.created_by !== a.userId) throw notFound();
  return hook;
}

/** H1, H2: url string of 1 to 2,048 characters; events a non-empty list of distinct known types. */
function readWebhookBody(body: Record<string, unknown>): { url: string; events: string[] } {
  assertKnownFields(body, ['url', 'events']);
  const { url, events } = body;
  if (typeof url !== 'string' || url.length === 0 || url.length > URL_MAX) throw bad(`url must be 1 to ${URL_MAX} characters`);
  if (!Array.isArray(events) || events.length === 0) throw bad('events must be a non-empty array');
  if (!events.every((e) => (EVENT_TYPES as readonly unknown[]).includes(e))) throw bad(`events must be from: ${EVENT_TYPES.join(', ')}`);
  if (new Set(events).size !== events.length) throw bad('events must not repeat');
  return { url, events: events as string[] };
}

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.post<{ Params: OrgParams }>('/orgs/:orgId/webhooks', async (req, reply) => {
    const a = await access(app, req);
    if (!isOwner(a) && !isLead(a)) throw forbidden();
    const { url, events } = readWebhookBody(readBody(req));
    await checkWebhookUrl(url, app.config.webhookAllowedHosts);
    const created = await createWebhook(app.pool, {
      orgId: a.orgId, createdBy: a.userId, scope: isOwner(a) ? 'owner' : 'lead', url, events,
    });
    reply.status(201);
    return { webhook: serializeWebhook(created.webhook), secret: created.secret };
  });

  app.get<{ Params: OrgParams; Querystring: Query }>('/orgs/:orgId/webhooks', async (req) => {
    const a = await access(app, req);
    if (!isOwner(a) && !isLead(a)) throw forbidden();
    const scope = `webhooks:${a.orgId}:${a.userId}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listWebhooks(app.pool, a.orgId, isOwner(a) ? null : a.userId, limit, after);
    return buildPage(rows, limit, secret, scope, serializeWebhook);
  });

  app.delete<{ Params: HookParams }>('/orgs/:orgId/webhooks/:webhookId', async (req, reply) => {
    const a = await access(app, req);
    const hook = await loadHook(app, a, req.params.webhookId);
    assertKnownFields(readBody(req), []);
    await deleteWebhook(app.pool, hook.id);
    reply.status(204).send();
  });

  app.get<{ Params: HookParams; Querystring: Query }>('/orgs/:orgId/webhooks/:webhookId/deliveries', async (req) => {
    const a = await access(app, req);
    const hook = await loadHook(app, a, req.params.webhookId);
    const scope = `deliveries:${hook.id}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    return buildPage(await listDeliveries(app.pool, hook.id, limit, after), limit, secret, scope, serializeDelivery);
  });
}
