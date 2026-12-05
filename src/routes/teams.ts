import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../http/auth.js';
import { AppError } from '../http/errors.js';
import { buildPage, decodeCursor, parseLimit } from '../http/pagination.js';
import { serializeMember, serializeTeam } from '../http/serializers.js';
import { assertKnownFields, readBody, requireString } from '../http/validate.js';
import { isId } from '../ids.js';
import { isOwner, loadAccess, type Access } from '../services/access.js';
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  getTeam,
  isTeamMember,
  listTeamMembers,
  listTeams,
  removeTeamMember,
  updateTeam,
} from '../services/teams.js';

type OrgParams = { orgId: string };
type TeamParams = OrgParams & { teamId: string };
type MemberParams = TeamParams & { userId: string };
type Query = { limit?: string; cursor?: string };

const ROLES = ['lead', 'member'] as const;
const forbidden = () => new AppError('forbidden', 'Forbidden');

function readName(body: Record<string, unknown>): string {
  return requireString(body, 'name', { min: 1, max: 200, trim: true });
}

/** null clears the parent; otherwise a string id (other-org or unknown ids are 404 later). */
function readParent(body: Record<string, unknown>): string | null {
  const parent = body.parent_team_id;
  if (parent === null || parent === undefined) return null;
  if (typeof parent !== 'string') throw new AppError('validation_error', 'parent_team_id must be a string or null');
  return parent;
}

function access(app: FastifyInstance, req: FastifyRequest<{ Params: OrgParams }>): Promise<Access> {
  return loadAccess(app.pool, req.params.orgId, requireUser(req).id);
}

/** Quick 403 for staff with no management right in the team at all; the service re-checks under the lock. */
function assertMayManage(a: Access, teamId: string): void {
  if (!isOwner(a) && !a.led.includes(teamId)) throw forbidden();
}

/** AD3 precedence (D51): a target who is not an org member is 404 before any 403. */
async function assertTargetInOrg(app: FastifyInstance, a: Access, req: FastifyRequest): Promise<void> {
  let userId: unknown;
  try {
    userId = readBody(req).user_id;
  } catch {
    return;
  }
  if (typeof userId !== 'string') return;
  if (!isId(userId)) throw new AppError('not_found', 'Not found');
  const { rowCount } = await app.pool.query('SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2', [
    a.orgId,
    userId,
  ]);
  if (!rowCount) throw new AppError('not_found', 'Not found');
}

export async function teamRoutes(app: FastifyInstance): Promise<void> {
  const secret = app.config.cursorSecret;

  app.post<{ Params: OrgParams }>('/orgs/:orgId/teams', async (req, reply) => {
    const a = await access(app, req);
    if (!isOwner(a) && a.led.length === 0) throw forbidden();
    const body = readBody(req);
    assertKnownFields(body, ['name', 'parent_team_id']);
    const team = await createTeam(app.pool, a, readName(body), readParent(body));
    reply.status(201);
    return { team: serializeTeam(team) };
  });

  app.get<{ Params: OrgParams; Querystring: Query }>('/orgs/:orgId/teams', async (req) => {
    const a = await access(app, req);
    const scope = `teams:${a.orgId}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    return buildPage(await listTeams(app.pool, a.orgId, limit, after), limit, secret, scope, serializeTeam);
  });

  app.patch<{ Params: TeamParams }>('/orgs/:orgId/teams/:teamId', async (req) => {
    const a = await access(app, req);
    const team = await getTeam(app.pool, a.orgId, req.params.teamId);
    if (!isOwner(a)) throw forbidden();
    const body = readBody(req);
    assertKnownFields(body, ['name', 'parent_team_id']);
    const patch: { name?: string; parent_team_id?: string | null } = {};
    if (body.name !== undefined) patch.name = readName(body);
    if ('parent_team_id' in body) patch.parent_team_id = readParent(body);
    return { team: serializeTeam(await updateTeam(app.pool, a, team.id, patch)) };
  });

  app.delete<{ Params: TeamParams }>('/orgs/:orgId/teams/:teamId', async (req, reply) => {
    const a = await access(app, req);
    const team = await getTeam(app.pool, a.orgId, req.params.teamId);
    if (!isOwner(a)) throw forbidden();
    assertKnownFields(readBody(req), []);
    await deleteTeam(app.pool, a, team.id);
    reply.status(204).send();
  });

  app.get<{ Params: TeamParams; Querystring: Query }>('/orgs/:orgId/teams/:teamId/members', async (req) => {
    const a = await access(app, req);
    const team = await getTeam(app.pool, a.orgId, req.params.teamId);
    const scope = `team-members:${team.id}`;
    const limit = parseLimit(req.query.limit);
    const after = decodeCursor(secret, scope, req.query.cursor);
    const rows = await listTeamMembers(app.pool, team.id, limit, after);
    return buildPage(rows, limit, secret, scope, serializeMember);
  });

  app.post<{ Params: TeamParams }>('/orgs/:orgId/teams/:teamId/members', async (req, reply) => {
    const a = await access(app, req);
    const team = await getTeam(app.pool, a.orgId, req.params.teamId);
    await assertTargetInOrg(app, a, req);
    assertMayManage(a, team.id);
    const body = readBody(req);
    assertKnownFields(body, ['user_id', 'role']);
    if (typeof body.user_id !== 'string') throw new AppError('validation_error', 'user_id must be a string');
    if (!ROLES.includes(body.role as (typeof ROLES)[number])) {
      throw new AppError('validation_error', 'role must be lead or member');
    }
    const member = await addTeamMember(app.pool, a, team.id, body.user_id, body.role as (typeof ROLES)[number]);
    reply.status(201);
    return { team_id: team.id, ...serializeMember(member) };
  });

  app.delete<{ Params: MemberParams }>('/orgs/:orgId/teams/:teamId/members/:userId', async (req, reply) => {
    const a = await access(app, req);
    const team = await getTeam(app.pool, a.orgId, req.params.teamId);
    if (!(await isTeamMember(app.pool, team.id, req.params.userId))) throw new AppError('not_found', 'Not found');
    assertMayManage(a, team.id);
    assertKnownFields(readBody(req), []);
    await removeTeamMember(app.pool, a, team.id, req.params.userId);
    reply.status(204).send();
  });
}
