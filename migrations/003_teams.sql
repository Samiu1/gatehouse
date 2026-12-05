-- Addendum A (AD1): nested teams inside an org, team memberships, and an optional team per event.
CREATE TABLE teams (
  id             TEXT PRIMARY KEY,
  seq            BIGSERIAL NOT NULL,
  org_id         TEXT NOT NULL REFERENCES orgs(id),
  name           TEXT NOT NULL,
  parent_team_id TEXT REFERENCES teams(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now()),
  CHECK (parent_team_id IS NULL OR parent_team_id <> id)
);
CREATE INDEX teams_org_idx ON teams (org_id, created_at, seq);
CREATE INDEX teams_parent_idx ON teams (parent_team_id);

CREATE TABLE team_memberships (
  team_id    TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id),
  seq        BIGSERIAL NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('lead', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now()),
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX team_memberships_user_idx ON team_memberships (user_id);
CREATE INDEX team_memberships_team_idx ON team_memberships (team_id, created_at, seq);

ALTER TABLE events ADD COLUMN team_id TEXT REFERENCES teams(id);
CREATE INDEX events_team_idx ON events (team_id);
