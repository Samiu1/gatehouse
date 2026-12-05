import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** Exact status/code registry (SPEC-NOTES §4). 500/503 are server-side only (D32). */
export const ERROR_STATUS = {
  validation_error: 400,
  team_too_deep: 400,
  team_cycle: 400,
  invalid_local_time: 400,
  invalid_card: 400,
  max_per_order_exceeded: 400,
  unsupported_media_type: 400,
  unauthenticated: 401,
  payment_declined: 402,
  forbidden: 403,
  not_found: 404,
  email_taken: 409,
  slug_taken: 409,
  already_member: 409,
  last_owner: 409,
  no_ticket_types: 409,
  event_cancelled: 409,
  quantity_below_sold: 409,
  sold_out: 409,
  sales_closed: 409,
  idempotency_conflict: 409,
  invalid_order_state: 409,
  already_refunded: 409,
  ticket_checked_in: 409,
  not_sold_out: 409,
  already_on_waitlist: 409,
  already_checked_in: 409,
  ticket_void: 409,
  team_not_empty: 409,
  payload_too_large: 413,
  rate_limited: 429,
  internal_error: 500,
  service_unavailable: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string = code) {
    super(message);
    this.code = code;
    this.status = ERROR_STATUS[code];
  }
}

export interface PublicError {
  status: number;
  code: ErrorCode;
  message: string;
}

export function errorBody(code: ErrorCode, message: string) {
  return { error: { code, message } };
}

/** Map any thrown value to a safe public error. Never exposes internal messages. */
export function toPublicError(err: unknown): PublicError {
  if (err instanceof AppError) {
    return { status: err.status, code: err.code, message: err.message };
  }
  const fe = err as Partial<FastifyError>;
  const status = typeof fe?.statusCode === 'number' ? fe.statusCode : 500;
  if (status === 413) {
    return { status: 413, code: 'payload_too_large', message: 'Request body is too large' };
  }
  if (status === 404) return { status: 404, code: 'not_found', message: 'Not found' };
  if (status >= 400 && status < 500) {
    return { status: 400, code: 'validation_error', message: 'Invalid request' };
  }
  return { status: 500, code: 'internal_error', message: 'Internal server error' };
}

function send(reply: FastifyReply, e: PublicError): void {
  reply.status(e.status).send(errorBody(e.code, e.message));
}

export function installErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: unknown, req: FastifyRequest, reply: FastifyReply) => {
    const pub = toPublicError(err);
    if (pub.status >= 500) req.log.error({ err }, 'unhandled error');
    send(reply, pub);
  });
  app.setNotFoundHandler((_req, reply) => {
    send(reply, { status: 404, code: 'not_found', message: 'Not found' });
  });
}

/** Router-level failures (bad percent-encoding in the path) never reach handlers. */
export function frameworkErrorHandler(
  _err: FastifyError,
  _req: FastifyRequest,
  reply: FastifyReply,
): void {
  send(reply, { status: 404, code: 'not_found', message: 'Not found' });
}
