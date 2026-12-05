-- 001_init: full schema from SPEC-NOTES §3.
-- created_at is truncated to milliseconds so it round-trips exactly through
-- JS Date in keyset cursors (created_at, seq).

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  seq           BIGSERIAL NOT NULL,
  email         TEXT NOT NULL,
  email_lower   TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE login_attempts (
  id          BIGSERIAL PRIMARY KEY,
  email_lower TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX login_attempts_email_idx ON login_attempts (email_lower, created_at);

CREATE TABLE orgs (
  id         TEXT PRIMARY KEY,
  seq        BIGSERIAL NOT NULL,
  name       TEXT NOT NULL,
  slug       TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);

CREATE TABLE memberships (
  org_id     TEXT NOT NULL REFERENCES orgs(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  seq        BIGSERIAL NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'staff')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now()),
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX memberships_org_idx ON memberships (org_id, created_at, seq);
CREATE INDEX memberships_user_idx ON memberships (user_id, created_at, seq);

CREATE TABLE events (
  id              TEXT PRIMARY KEY,
  seq             BIGSERIAL NOT NULL,
  org_id          TEXT NOT NULL REFERENCES orgs(id),
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  timezone        TEXT NOT NULL,
  starts_at_local TEXT NOT NULL,
  ends_at_local   TEXT NOT NULL,
  starts_at       TIMESTAMPTZ NOT NULL,
  ends_at         TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft', 'published', 'cancelled')),
  has_cover       BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX events_org_idx ON events (org_id, created_at, seq);
CREATE INDEX events_published_idx ON events (created_at, seq) WHERE status = 'published';

CREATE TABLE event_covers (
  event_id   TEXT PRIMARY KEY REFERENCES events(id),
  mime       TEXT NOT NULL,
  bytes      BYTEA NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ticket_types (
  id            TEXT PRIMARY KEY,
  seq           BIGSERIAL NOT NULL,
  event_id      TEXT NOT NULL REFERENCES events(id),
  name          TEXT NOT NULL,
  price_cents   BIGINT NOT NULL CHECK (price_cents >= 0),
  quantity      INTEGER NOT NULL CHECK (quantity >= 1),
  max_per_order INTEGER NOT NULL CHECK (max_per_order >= 1),
  sales_start   TIMESTAMPTZ,
  sales_end     TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX ticket_types_event_idx ON ticket_types (event_id, created_at, seq);

CREATE TABLE orders (
  id          TEXT PRIMARY KEY,
  seq         BIGSERIAL NOT NULL,
  org_id      TEXT NOT NULL REFERENCES orgs(id),
  event_id    TEXT NOT NULL REFERENCES events(id),
  user_id     TEXT NOT NULL REFERENCES users(id),
  total_cents BIGINT NOT NULL CHECK (total_cents >= 0),
  status      TEXT NOT NULL CHECK (status IN
              ('pending', 'paid', 'expired', 'cancelled', 'refunded', 'partially_refunded')),
  expires_at  TIMESTAMPTZ,
  card_last4  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX orders_org_idx ON orders (org_id, created_at, seq);
CREATE INDEX orders_user_idx ON orders (user_id, created_at, seq);
CREATE INDEX orders_event_status_idx ON orders (event_id, status);
CREATE INDEX orders_pending_expiry_idx ON orders (expires_at) WHERE status = 'pending';

CREATE TABLE order_items (
  id               TEXT PRIMARY KEY,
  order_id         TEXT NOT NULL REFERENCES orders(id),
  ticket_type_id   TEXT NOT NULL REFERENCES ticket_types(id),
  quantity         INTEGER NOT NULL CHECK (quantity >= 1),
  unit_price_cents BIGINT NOT NULL CHECK (unit_price_cents >= 0),
  UNIQUE (order_id, ticket_type_id)
);
CREATE INDEX order_items_order_idx ON order_items (order_id);
CREATE INDEX order_items_tt_idx ON order_items (ticket_type_id, order_id);

CREATE TABLE tickets (
  id                 TEXT PRIMARY KEY,
  seq                BIGSERIAL NOT NULL,
  event_id           TEXT NOT NULL REFERENCES events(id),
  order_id           TEXT REFERENCES orders(id),
  ticket_type_id     TEXT NOT NULL REFERENCES ticket_types(id),
  holder_email       TEXT NOT NULL,
  holder_email_lower TEXT NOT NULL,
  holder_name        TEXT NOT NULL,
  price_cents        BIGINT NOT NULL CHECK (price_cents >= 0),
  code               TEXT NOT NULL UNIQUE,
  status             TEXT NOT NULL DEFAULT 'valid'
                     CHECK (status IN ('valid', 'checked_in', 'void')),
  checked_in_at      TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX tickets_event_idx ON tickets (event_id, created_at, seq);
CREATE INDEX tickets_order_idx ON tickets (order_id);
CREATE INDEX tickets_holder_idx ON tickets (holder_email_lower, created_at, seq);
CREATE INDEX tickets_live_tt_idx ON tickets (ticket_type_id) WHERE status IN ('valid', 'checked_in');

CREATE TABLE waitlist_entries (
  id             TEXT PRIMARY KEY,
  seq            BIGSERIAL NOT NULL,
  ticket_type_id TEXT NOT NULL REFERENCES ticket_types(id),
  user_id        TEXT NOT NULL REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now()),
  UNIQUE (ticket_type_id, user_id)
);
CREATE INDEX waitlist_tt_idx ON waitlist_entries (ticket_type_id, created_at, seq);

CREATE TABLE refunds (
  id           TEXT PRIMARY KEY,
  seq          BIGSERIAL NOT NULL,
  org_id       TEXT NOT NULL REFERENCES orgs(id),
  order_id     TEXT NOT NULL REFERENCES orders(id),
  ticket_ids   TEXT[] NOT NULL,
  amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX refunds_order_idx ON refunds (order_id);

CREATE TABLE ledger_entries (
  id           TEXT PRIMARY KEY,
  seq          BIGSERIAL NOT NULL,
  org_id       TEXT NOT NULL REFERENCES orgs(id),
  order_id     TEXT NOT NULL REFERENCES orders(id),
  type         TEXT NOT NULL CHECK (type IN ('payment', 'refund')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX ledger_org_idx ON ledger_entries (org_id, created_at, seq);
CREATE INDEX ledger_summary_idx ON ledger_entries (org_id, type) INCLUDE (amount_cents);

-- L2: the ledger is append-only, enforced in the database.
CREATE FUNCTION ledger_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER ledger_no_update_delete
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();

CREATE TABLE idempotency_keys (
  user_id       TEXT NOT NULL REFERENCES users(id),
  scope         TEXT NOT NULL,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER,
  response_body JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, scope, key)
);
CREATE INDEX idempotency_created_idx ON idempotency_keys (created_at);

CREATE TABLE webhooks (
  id         TEXT PRIMARY KEY,
  seq        BIGSERIAL NOT NULL,
  org_id     TEXT NOT NULL REFERENCES orgs(id),
  url        TEXT NOT NULL,
  events     TEXT[] NOT NULL,
  secret     TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX webhooks_org_idx ON webhooks (org_id, created_at, seq);

CREATE TABLE webhook_events (
  id              TEXT PRIMARY KEY,
  webhook_id      TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_type      TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX webhook_events_due_idx ON webhook_events (next_attempt_at) WHERE status = 'pending';

CREATE TABLE webhook_deliveries (
  id               TEXT PRIMARY KEY,
  seq              BIGSERIAL NOT NULL,
  webhook_id       TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  webhook_event_id TEXT NOT NULL REFERENCES webhook_events(id) ON DELETE CASCADE,
  status_code      INTEGER,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT date_trunc('milliseconds', now())
);
CREATE INDEX webhook_deliveries_idx ON webhook_deliveries (webhook_id, created_at, seq);
