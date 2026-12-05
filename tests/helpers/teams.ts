import { newId } from '../../src/ids.js';
import { testPool } from './app.js';

/** Insert a team directly (bypasses the API's permission checks). */
export async function seedTeam(orgId: string, name: string, parentTeamId: string | null = null): Promise<string> {
  const id = newId();
  await testPool().query('INSERT INTO teams (id, org_id, name, parent_team_id) VALUES ($1, $2, $3, $4)', [
    id, orgId, name, parentTeamId,
  ]);
  return id;
}

export async function joinTeam(teamId: string, userId: string, role: 'lead' | 'member' = 'member') {
  await testPool().query('INSERT INTO team_memberships (team_id, user_id, role) VALUES ($1, $2, $3)', [
    teamId, userId, role,
  ]);
}

/** An event row with a team, inserted directly. */
export async function seedEvent(orgId: string, teamId: string | null, status = 'draft'): Promise<string> {
  const id = newId();
  await testPool().query(
    `INSERT INTO events (id, org_id, team_id, title, timezone, starts_at_local, ends_at_local, starts_at, ends_at, status)
     VALUES ($1, $2, $3, 'E', 'UTC', '2027-06-10T19:00', '2027-06-10T22:00',
             '2027-06-10T19:00Z', '2027-06-10T22:00Z', $4)`,
    [id, orgId, teamId, status],
  );
  return id;
}
