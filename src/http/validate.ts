import sjson from 'secure-json-parse';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

/** JSON body limit (C6, D5). Larger bodies get 413 payload_too_large. */
export const JSON_BODY_LIMIT = 1_048_576;

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the body parser instead of throwing, so guards run first (D2). */
    bodyParseError?: 'invalid_json' | 'unsupported_content_type';
  }
}

/**
 * Body parsers never throw on bad input. They record the problem and the
 * handler raises 400 via readBody() after auth, 404 and 403 checks.
 */
export function installBodyParsers(app: FastifyInstance): void {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: JSON_BODY_LIMIT },
    (req, body, done) => {
      const text = body as string;
      if (text.trim() === '') return done(null, {});
      try {
        done(null, sjson.parse(text, undefined, { protoAction: 'remove', constructorAction: 'remove' }));
      } catch {
        req.bodyParseError = 'invalid_json';
        done(null, undefined);
      }
    },
  );
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: JSON_BODY_LIMIT }, (req, _b, done) => {
    req.bodyParseError = 'unsupported_content_type';
    done(null, undefined);
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Call inside handlers after guards. Missing body counts as {}. */
export function readBody(req: FastifyRequest): Record<string, unknown> {
  if (req.bodyParseError === 'invalid_json') {
    throw new AppError('validation_error', 'Malformed JSON body');
  }
  if (req.bodyParseError === 'unsupported_content_type') {
    throw new AppError('validation_error', 'Content-Type must be application/json');
  }
  const body = req.body ?? {};
  if (!isPlainObject(body)) {
    throw new AppError('validation_error', 'Request body must be a JSON object');
  }
  return body;
}

/** D33: any body field the route does not define is a 400, not silently ignored. */
export function assertKnownFields(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new AppError('validation_error', `Unknown field: ${key.slice(0, 100)}`);
    }
  }
}
