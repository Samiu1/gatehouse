import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import type { Pool } from './db/pool.js';
import { installAuth } from './http/auth.js';
import { frameworkErrorHandler, installErrorHandling } from './http/errors.js';
import { installBodyParsers, JSON_BODY_LIMIT } from './http/validate.js';
import { attendeeImportRoutes } from './routes/attendeeImport.js';
import { attendeeRoutes } from './routes/attendees.js';
import { authRoutes } from './routes/auth.js';
import { coverRoutes } from './routes/covers.js';
import { eventRoutes } from './routes/events.js';
import { healthRoutes } from './routes/health.js';
import { orderListRoutes } from './routes/orderLists.js';
import { orderRoutes } from './routes/orders.js';
import { orgRoutes } from './routes/orgs.js';
import { publicRoutes } from './routes/public.js';
import { refundRoutes } from './routes/refunds.js';
import { teamRoutes } from './routes/teams.js';
import { waitlistRoutes } from './routes/waitlist.js';
import { webhookRoutes } from './routes/webhooks.js';

declare module 'fastify' {
  interface FastifyInstance {
    pool: Pool;
    config: Config;
  }
}

/** C12: never log credentials, card numbers, secrets or tokens. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  '*.password',
  '*.card_number',
  '*.secret',
  '*.token',
];

const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 10_000;

/**
 * SEC-2: every response is nosniff and cannot be framed or run anything if a
 * browser renders it; responses to authenticated requests are not cached.
 * Routes that set their own value (the public cover) keep it.
 */
function installSecurityHeaders(app: FastifyInstance): void {
  app.addHook('onSend', async (req, reply, payload) => {
    const set = (name: string, value: string) => {
      if (!reply.hasHeader(name)) reply.header(name, value);
    };
    set('x-content-type-options', 'nosniff');
    set('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    set('x-frame-options', 'DENY');
    set('referrer-policy', 'no-referrer');
    if (req.headers.authorization) set('cache-control', 'no-store');
    return payload;
  });
}

export interface AppDeps {
  pool: Pool;
  config: Config;
  /** SEC-3: a request must arrive in full within this time (default 30 s), else 408. */
  requestTimeoutMs?: number;
  /** false disables logging; a stream captures it (tests). */
  logger?: false | { stream?: { write(msg: string): void }; level?: string };
}

function loggerOptions(deps: AppDeps) {
  if (deps.logger === false) return false;
  return {
    level: deps.logger?.level ?? process.env.LOG_LEVEL ?? 'info',
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
    ...(deps.logger?.stream ? { stream: deps.logger.stream } : {}),
  };
}

/** Build the app without listening. Routes are registered under /api (C2). */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const requestTimeout = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const app = Fastify({
    logger: loggerOptions(deps),
    bodyLimit: JSON_BODY_LIMIT,
    frameworkErrors: frameworkErrorHandler,
    requestTimeout,
    // D93: Node enforces requestTimeout only if it is given at server creation with
    // headersTimeout no larger, and only when it sweeps connections (30 s by default).
    http: {
      requestTimeout,
      headersTimeout: Math.min(HEADERS_TIMEOUT_MS, requestTimeout),
      connectionsCheckingInterval: Math.min(1000, Math.ceil(requestTimeout / 2)),
    },
  });
  installSecurityHeaders(app);
  app.decorate('pool', deps.pool);
  app.decorate('config', deps.config);
  installBodyParsers(app);
  installErrorHandling(app);
  installAuth(app);
  await app.register(healthRoutes, { prefix: '/api' });
  await app.register(authRoutes, { prefix: '/api' });
  await app.register(orgRoutes, { prefix: '/api' });
  await app.register(eventRoutes, { prefix: '/api' });
  await app.register(publicRoutes, { prefix: '/api' });
  await app.register(orderRoutes, { prefix: '/api' });
  await app.register(orderListRoutes, { prefix: '/api' });
  await app.register(teamRoutes, { prefix: '/api' });
  await app.register(refundRoutes, { prefix: '/api' });
  await app.register(waitlistRoutes, { prefix: '/api' });
  await app.register(attendeeRoutes, { prefix: '/api' });
  await app.register(attendeeImportRoutes, { prefix: '/api' });
  await app.register(coverRoutes, { prefix: '/api' });
  await app.register(webhookRoutes, { prefix: '/api' });
  return app;
}
