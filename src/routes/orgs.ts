import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { loadMembership, requireRole, type Role } from '../http/guards.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeMember, serializeOrg } from '../http/serializers.js';
import { assertKnownFields, readBody, requireEmail, requireString } from '../http/validate.js';
import { isId } from '../ids.js';
import {
  addMember,
  changeRole,
  createOrg,
  findMember,
  getOrg,
  listMembers,
  listMyOrgs,
  removeMember,
} from '../services/orgs.js';

/** M2, D11: lowercase only; uppercase is rejected, not folded. */
const SLUG_PATTERN = /^[a-z0-9-]{3,40}$/;
const ROLES: readonly Role[] = ['owner', 'staff'];

type OrgParams = { orgId: string };
type MemberParams = { orgId: string; userId: string };
type Query = { limit?: string; cursor?: string };

function requireSlug(body: Record<string, unknown>): string {
  const slug = body.slug;
  if (typeof slug !== 'string' || !SLUG_PATTERN.test(slug)) {
    throw new AppError('validation_error', 'slug must be 3 to 40 lowercase letters, digits or hyphens');
  }
  return slug;
}

function requireRoleField(body: Record<string, unknown>): Role {
  const role = body.role;
  if (typeof role !== 'string' || !ROLES.includes(role as Role)) {
    throw new AppError('validation_error', 'role must be owner or staff');
  }
  return role as Role;
}

/** 404 (caller not a member) -> 404 (target not a member) -> 403 -> 400 (GOTCHAS, Phase 2). */
async function guardMemberRoute(app: FastifyInstance, req: FastifyRequest<{ Params: MemberParams }>) {
  const user = requireUser(req);
  const m = await loadMembership(app.pool, req.params.orgId, user.id);
  const { userId } = req.params;
  if (!isId(userId) || !(await findMember(app.pool, m.orgId, userId))) {
    throw new AppError('not_found', 'Not found');
  }
  requireRole(m, ['owner']);
  return { m, userId };
}

export async function orgRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.post('/orgs', async (req, reply) => {
    const user = requireUser(req);
    const body = readBody(req);
    assertKnownFields(body, ['name', 'slug']);
    const name = requireString(body, 'name', { min: 1, max: 200, trim: true });
    const slug = requireSlug(body);
    const org = await createOrg(app.pool, user.id, name, slug);
    reply.status(201);
    return { org: serializeOrg(org) };
  });

  app.get<{ Querystring: Query }>('/orgs', async (req) => {
    const user = requireUser(req);
    const scope = `orgs:${user.id}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listMyOrgs(app.pool, user.id, limit, after);
    return buildPage(rows, limit, secret, scope, (r) => ({
      ...serializeOrg({ ...r, created_at: r.org_created_at }),
      role: r.role,
    }));
  });

  app.get<{ Params: OrgParams }>('/orgs/:orgId', async (req) => {
    const m = await loadMembership(app.pool, req.params.orgId, requireUser(req).id);
    return { org: serializeOrg(await getOrg(app.pool, m.orgId)) };
  });

  app.get<{ Params: OrgParams; Querystring: Query }>('/orgs/:orgId/members', async (req) => {
    const m = await loadMembership(app.pool, req.params.orgId, requireUser(req).id);
    const scope = `members:${m.orgId}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listMembers(app.pool, m.orgId, limit, after);
    return buildPage(rows, limit, secret, scope, serializeMember);
  });

  app.post<{ Params: OrgParams }>('/orgs/:orgId/members', async (req, reply) => {
    const m = await loadMembership(app.pool, req.params.orgId, requireUser(req).id);
    requireRole(m, ['owner']);
    const body = readBody(req);
    assertKnownFields(body, ['email', 'role']);
    const email = requireEmail(body);
    const role = requireRoleField(body);
    const member = await addMember(app.pool, m.orgId, email, role);
    reply.status(201);
    return serializeMember(member);
  });

  app.patch<{ Params: MemberParams }>('/orgs/:orgId/members/:userId', async (req) => {
    const { m, userId } = await guardMemberRoute(app, req);
    const body = readBody(req);
    assertKnownFields(body, ['role']);
    const role = requireRoleField(body);
    return serializeMember(await changeRole(app.pool, m.orgId, m.userId, userId, role));
  });

  app.delete<{ Params: MemberParams }>('/orgs/:orgId/members/:userId', async (req, reply) => {
    const { m, userId } = await guardMemberRoute(app, req);
    assertKnownFields(readBody(req), []);
    await removeMember(app.pool, m.orgId, m.userId, userId);
    reply.status(204).send();
  });
}
