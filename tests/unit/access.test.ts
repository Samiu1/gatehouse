import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { canSeeEvent, coveredTeamIds, leadsEvent, loadAccess } from '../../src/services/access.js';
import { closeTestPool, resetDb, testPool } from '../helpers/app.js';
import { seedOrg, seedUser } from '../helpers/fixtures.js';
import { joinTeam, seedTeam } from '../helpers/teams.js';

beforeEach(resetDb);
afterAll(closeTestPool);

/** Toronto > {Music > Jazz, Sports}, plus Montreal. */
async function tree() {
  const owner = await seedUser();
  const staff = await seedUser();
  const orgId = await seedOrg([{ user: owner, role: 'owner' }, { user: staff, role: 'staff' }]);
  const toronto = await seedTeam(orgId, 'Toronto');
  const music = await seedTeam(orgId, 'Music', toronto);
  const jazz = await seedTeam(orgId, 'Jazz', music);
  const sports = await seedTeam(orgId, 'Sports', toronto);
  const montreal = await seedTeam(orgId, 'Montreal');
  return { owner, staff, orgId, toronto, music, jazz, sports, montreal };
}

describe('AD1/AD8 access module', () => {
  it('AD1: the teams and team_memberships tables exist with the role check', async () => {
    const t = await tree();
    await expect(joinTeam(t.music, t.staff.id, 'admin' as 'lead')).rejects.toThrow();
    await joinTeam(t.music, t.staff.id, 'lead');
    await expect(joinTeam(t.music, t.staff.id, 'member')).rejects.toThrow();
  });

  it('AD8: coveredTeamIds is the user\'s teams plus all descendants, never ancestors or siblings', async () => {
    const t = await tree();
    await joinTeam(t.music, t.staff.id);
    expect((await coveredTeamIds(testPool(), t.orgId, t.staff.id)).sort()).toEqual([t.music, t.jazz].sort());
    await joinTeam(t.montreal, t.staff.id);
    expect((await coveredTeamIds(testPool(), t.orgId, t.staff.id)).sort()).toEqual([t.music, t.jazz, t.montreal].sort());
  });

  it('AD8: owner sees everything; staff in no team sees everything; staff in teams sees only covered or no-team events', async () => {
    const t = await tree();
    const owner = await loadAccess(testPool(), t.orgId, t.owner.id);
    const free = await loadAccess(testPool(), t.orgId, t.staff.id);
    for (const team of [null, t.toronto, t.music, t.sports]) {
      expect(canSeeEvent(owner, team)).toBe(true);
      expect(canSeeEvent(free, team)).toBe(true);
    }
    await joinTeam(t.music, t.staff.id);
    await joinTeam(t.toronto, t.owner.id);
    const scoped = await loadAccess(testPool(), t.orgId, t.staff.id);
    expect([null, t.music, t.jazz, t.toronto, t.sports, t.montreal].map((x) => canSeeEvent(scoped, x)))
      .toEqual([true, true, true, false, false, false]);
    const ownerInTeam = await loadAccess(testPool(), t.orgId, t.owner.id);
    expect(canSeeEvent(ownerInTeam, t.montreal)).toBe(true);
  });

  it('AD8: covers vs leads on a no-team event: covered by all, led by nobody', async () => {
    const t = await tree();
    await joinTeam(t.toronto, t.staff.id, 'lead');
    const lead = await loadAccess(testPool(), t.orgId, t.staff.id);
    expect(canSeeEvent(lead, null)).toBe(true);
    expect(leadsEvent(lead, null)).toBe(false);
    expect(leadsEvent(lead, t.jazz)).toBe(true);
    expect(leadsEvent(lead, t.montreal)).toBe(false);
    const owner = await loadAccess(testPool(), t.orgId, t.owner.id);
    expect(leadsEvent(owner, null)).toBe(false);
  });

  it('AD8: a member (not lead) covers but does not lead', async () => {
    const t = await tree();
    await joinTeam(t.music, t.staff.id, 'member');
    await joinTeam(t.jazz, t.staff.id, 'lead');
    const a = await loadAccess(testPool(), t.orgId, t.staff.id);
    expect(canSeeEvent(a, t.music)).toBe(true);
    expect(leadsEvent(a, t.music)).toBe(false);
    expect(leadsEvent(a, t.jazz)).toBe(true);
  });
});
