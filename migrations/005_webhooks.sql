-- Phase 8 + Addendum A (AD12): who created a webhook and its scope, fixed at creation.
-- 'owner' webhooks receive every subscribed event of the org; 'lead' webhooks only events their creator leads at fire time.
ALTER TABLE webhooks
  ADD COLUMN created_by TEXT REFERENCES users(id),
  ADD COLUMN scope TEXT NOT NULL DEFAULT 'owner' CHECK (scope IN ('owner', 'lead'));
CREATE INDEX webhooks_created_by_idx ON webhooks (org_id, created_by, created_at, seq);
CREATE INDEX webhook_events_hook_idx ON webhook_events (webhook_id);
