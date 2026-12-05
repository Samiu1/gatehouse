import type { FastifyInstance } from 'fastify';
import { requireUser } from '../http/auth.js';
import { serializeUser } from '../http/serializers.js';
import {
  assertKnownFields,
  readBody,
  requireEmail,
  requireString,
  requireStringField,
} from '../http/validate.js';
import { loginUser, registerUser, revokeSession } from '../services/auth.js';
import { PASSWORD_MAX, PASSWORD_MIN } from '../services/passwords.js';

/** A2: 10 to 1,024 characters, never trimmed. */
const PASSWORD_RULE = { min: PASSWORD_MIN, max: PASSWORD_MAX, allowNul: true };

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post('/auth/register', async (req, reply) => {
    const body = readBody(req);
    assertKnownFields(body, ['email', 'password', 'name']);
    const email = requireEmail(body);
    const password = requireString(body, 'password', PASSWORD_RULE);
    const name = requireString(body, 'name', { min: 1, max: 200, trim: true });
    const { user, token } = await registerUser(app.pool, { email, password, name });
    reply.status(201);
    return { user: serializeUser(user), token };
  });

  app.post('/auth/login', async (req) => {
    const body = readBody(req);
    assertKnownFields(body, ['email', 'password']);
    // Types are checked (400); any string value that cannot match is a plain 401 (D36).
    const email = requireStringField(body, 'email').trim();
    const password = requireStringField(body, 'password');
    const { user, token } = await loginUser(app.pool, email, password);
    return { user: serializeUser(user), token };
  });

  app.post('/auth/logout', async (req, reply) => {
    requireUser(req);
    assertKnownFields(readBody(req), []);
    await revokeSession(app.pool, req.sessionTokenHash as string);
    reply.status(204).send();
  });

  app.get('/me', async (req) => ({ user: serializeUser(requireUser(req)) }));
}
