# Architecture

## Overview
Gatehouse is a single Fastify app (Node 20, TypeScript) backed by PostgreSQL 16. It serves every route under `/api` on port 8080. Route plugins stay thin. Business rules live in services. Every JSON shape is built in one serializer module. Correctness under load comes from Postgres row locks taken in one fixed order, one transaction per invariant. Two in-process workers handle hold expiry and webhook delivery. Webhook events go through an outbox, so they are written in the same transaction as the change that fires them. Data access is plain SQL through a `pg` pool, with no ORM.

## Components
```mermaid
flowchart LR
  Client([HTTP client]) -->|":8080 /api"| Hooks

  subgraph App["app container (Node 20, Fastify 5)"]
    Hooks["onRequest: http/auth.ts<br/>bearer -> session (401)<br/>onSend: security headers"] --> Routes["routes/*<br/>thin plugins"]
    Routes --> Access["services/access.ts<br/>membership, team visibility (404)<br/>role checks (403)"]
    Routes --> Validate["http/validate.ts, multipart.ts<br/>body, query, files (400/413)"]
    Routes --> Services["services/*<br/>orders, payments, refunds, waitlist,<br/>attendees, import, covers, teams, webhooks"]
    Routes --> Ser["http/serializers.ts<br/>the only JSON shape builder"]
    Services --> Pool["db/pool.ts<br/>pg.Pool (20) + withTx"]
    Expiry["workers/expiry.ts<br/>every 250 ms: expire holds,<br/>promote waitlists (SKIP LOCKED)"] --> Pool
    WH["workers/webhooks.ts<br/>outbox delivery pool (SKIP LOCKED)"] --> Pool
    Migrate["db/migrate.ts<br/>runs on start"] --> Pool
  end

  Pool --> DB[("db container<br/>Postgres 16, named volume")]
  WH -->|"SSRF re-check, pinned address,<br/>HMAC signature, 5 s timeout, no redirects"| Receiver([Webhook receiver])
```

## Module layout
| Path | Responsibility |
|---|---|
| `src/config.ts` | Env only: `PORT`, `DATABASE_URL`, `CURSOR_SECRET`, `ORDER_HOLD_SECONDS`, `WEBHOOK_RETRY_BASE_SECONDS`, `WEBHOOK_ALLOWED_HOSTS` |
| `src/db/pool.ts`, `migrate.ts` | Pool, `withTx(fn)`, forward-only `migrations/*.sql` tracked in `schema_migrations` |
| `src/http/errors.ts` | `AppError` + exact status/code registry |
| `src/http/pagination.ts` | HMAC-signed keyset cursors, scoped per endpoint and parent ids |
| `src/http/auth.ts`, `validate.ts`, `multipart.ts` | Bearer sessions (401); body, query and upload validation (400/413) that runs after the access checks |
| `src/routes/*.ts` | One Fastify plugin per area; parse params, call `access.ts` and a service, serialize |
| `src/http/serializers.ts` | Every API and webhook payload, snake_case, `toISOString()` dates |
| `src/services/inventory.ts` | `consumedSql()`: the inventory equation, written once and used by every stock read |
| `src/services/orders.ts`, `payments.ts`, `orderQueries.ts` | Order creation, pay and cancel under the lock order; order and ticket reads |
| `src/workers/expiry.ts` | Sweeper: every 250 ms marks overdue pending orders `expired` and promotes waitlists of open events (`SKIP LOCKED`) |
| `src/routes/covers.ts`, `src/services/covers.ts`, `src/http/multipart.ts` | Phase 9: cover upload (magic-byte detection, upsert under the event lock) and public cover GET; multipart registration and file reading shared with import |
| `src/routes/attendeeImport.ts`, `src/services/attendeeImport.ts`, `src/http/csvParse.ts` | Phase 10: CSV import (multipart, RFC 4180 parsing, row validation, comp tickets under the order lock order) |
| `src/services/webhooks.ts`, `ssrf.ts`, `src/workers/webhooks.ts` | Phase 8: webhook management and the transactional outbox (`fireWebhooks`), SSRF checks with a pinned address, and the leased delivery worker with backoff |
| `src/services/attendees.ts`, `src/http/csv.ts` | Phase 7: check-in (conditional UPDATE), attendee search, CSV export rows and formula-safe cells |
| `src/services/waitlist.ts` | Phase 6: join, leave, position, and `promoteWaitlist`, the one promotion helper used by cancel, refund, the sweeper and order creation |
| `src/services/refunds.ts`, `ledger.ts`, `eventCancel.ts` | Phase 5: refunds under the order lock order, ledger page and SQL summary, event cancellation under the event lock |
| `src/services/access.ts` | Addendum A: the one rule for who sees and leads which events (owner, staff in no team, staff in teams via a recursive CTE over the team tree) |
| `src/services/teams.ts` | Team tree and team memberships; every change locks the org row |
| `src/services/idempotency.ts` | Insert-first replay engine |
| `tests/` | `helpers` (app, fixtures, events, teams, multipart), `unit` (config, ids, SSRF), `integration` (one file per area, plus `security` and `load`) |

## Invariants (never violate)
1. **Error pipeline:** 401 auth -> 404 resource / parent chain / tenant -> 403 role or ownership -> 400/413 validation -> 409 state -> 402 payment.
2. **Parent-chain scoping:** nested routes check the full chain in SQL (`tt.event_id = event.id AND event.org_id = org.id`). Mismatch is 404, never 403.
3. **Global lock order:** idempotency key -> orgs -> events -> ticket_types (by id, `COLLATE "C"`) -> orders (by id) -> tickets (by id) -> waitlist_entries. This order prevents deadlocks. Order creates, pays and ledger writes touch the org row only through foreign keys (a key-share, after the event lock), so nothing that takes an event lock may first lock the org. Teams (D58): tree and membership changes lock the org FOR UPDATE and never touch event locks; event updates lock the event, then key-share the target team; event creates key-share the org, then the team; team delete takes the team FOR UPDATE after the org. Pay and cancel share-lock the order's ticket types before the order, so a new order cannot resell a hold while it is being paid.
4. **Inventory equation:** `consumed = tickets(valid, checked_in) + qty of pending orders with expires_at > statement_timestamp()`; `remaining = max(0, quantity - consumed - waiting)`, where `waiting` is the number of people on the ticket type's waitlist (D74). Clocks are read in a statement issued after the row locks, never at transaction start.
5. **Release is lazy:** a hold stops counting the moment its order leaves `pending` or passes `expires_at`; there is no separate release step to forget. Freed units go to the waitlist first: promotion runs inside order cancel, refund and order creation, on buyer reads, and in the sweeper. Event cancellation releases without promoting.

## Data model
Opaque IDs: 16 random bytes, base64url, stored as TEXT. Each paginated table has a `seq BIGSERIAL` tie-breaker for `(created_at, seq)` keyset pagination.

| Domain | Tables | Notable constraints and indexes |
|---|---|---|
| Identity | `users`, `sessions`, `login_attempts` | UNIQUE(email_lower); sessions keyed by token SHA-256; (email_lower, created_at) for the rate limit |
| Tenancy | `orgs`, `memberships` | UNIQUE(slug); PK(org_id, user_id); role CHECK owner/staff |
| Catalog | `events`, `event_covers`, `ticket_types` | status CHECK draft/published/cancelled; partial index on published; `events.has_cover` flag so lists never read cover bytes; cover PK(event_id), one row per event |
| Teams (Addendum A) | `teams`, `team_memberships`, `events.team_id` | Team tree via `parent_team_id` (index), depth and cycle checks under the org row lock; PK(team_id, user_id); role CHECK lead/member; `events_team_idx` |
| Sales | `orders`, `order_items`, `tickets`, `waitlist_entries` | partial (expires_at) WHERE pending; UNIQUE ticket code; partial (ticket_type_id) WHERE valid/checked_in; UNIQUE(ticket_type_id, user_id) |
| Money | `refunds`, `ledger_entries` | Append-only ledger, type CHECK payment/refund; (org_id, type) INCLUDE amount_cents for the summary |
| Idempotency | `idempotency_keys` | PK(user_id, scope, key) is the concurrency guard |
| Webhooks | `webhooks`, `webhook_events`, `webhook_deliveries` | `created_by` and `scope` (owner/lead) fixed at creation; outbox partial (next_attempt_at) WHERE pending; CASCADE from webhook to events to deliveries, each cascade column indexed (LOAD-1) |

Every list is keyset-paginated on `(scope, created_at, seq)` with a matching index (see the index list in `migrations/001_init.sql` to `006_load_indexes.sql`). Full column list: `docs/SPEC-NOTES.md` §3.

## Errors and response shapes
- Every non-2xx: `{"error":{"code":"<code>","message":"<detail>"}}`. Codes are fixed per status in `errors.ts` (SPEC-NOTES §4).
- Never 415, 422 or 500 for client errors. Fastify 415 -> 400 `validation_error`. Body over 1 MB -> 413 `payload_too_large`. Bad JSON is deferred and raised as 400 after the guards.
- Money in integer cents. Timestamps end in `Z`. Ticket codes never appear in attendee lists or webhook payloads.
- An order shows as `expired` once `expires_at <= now()`, even before the sweeper runs.

## Concurrency and performance

**Rules**

- Every race-prone write is one transaction with row locks taken in a single global order: event, ticket types by id (`COLLATE "C"`), orders, tickets, waitlist. Order creation key-shares the event and locks ticket types FOR UPDATE; pay key-shares the event and share-locks ticket types before locking the order; event cancel locks the event FOR UPDATE first; team operations lock the org row (D58).
- Stock is never a stored counter: `consumed` is computed under the ticket-type lock from live tickets plus unexpired holds (`statement_timestamp()`), and `remaining` also subtracts the waitlist (D74).
- Uniqueness lives in the database: emails, slugs, memberships, ticket codes, order items, waitlist entries, idempotency keys (insert-first, so concurrent duplicates wait and replay one response).
- Single-winner updates are conditional: check-in is `UPDATE ... WHERE status = 'valid'`; pay re-reads the order under lock.
- Background work (hold expiry, waitlist promotion, webhook delivery) uses `FOR UPDATE SKIP LOCKED`, so workers and requests never block each other.
- Pool: 20 connections per app process (Postgres allows 100); `connectionTimeoutMillis` 5 s.

**Indexes**: every list is keyset-paginated on `(scope, created_at, seq)` with a matching index; every foreign key that cascades has an index on its column (LOAD-1 asserts this from the catalog). No N+1: lists load items, ticket types and remaining counts in batched queries.

**Measured on 2026-12-05** (Docker on a laptop, 50 connections x 15 s, seeded org with 20 events, 500 paid orders, 1,000 tickets, refunds):

| Route | req/s | p50 ms | p97.5 ms | p99 ms | non-2xx |
|---|---|---|---|---|---|
| `GET /api/events` | 2,151 | 22 | 30 | 31 | 0 |
| `GET /api/events/{id}` | 5,810 | 8 | 11 | 14 | 0 |
| `GET /api/orders/{id}` | 3,017 | 16 | 20 | 22 | 0 |
| `GET /api/orgs/{id}/orders` | 1,479 | 33 | 40 | 44 | 0 |
| `GET .../attendees` | 1,937 | 24 | 32 | 41 | 0 |
| `GET .../attendees?q=` | 2,027 | 23 | 32 | 36 | 0 |
| `GET /api/orgs/{id}/ledger` | 2,348 | 20 | 28 | 36 | 0 |
| `POST /api/events/{id}/orders` (one ticket type, unique keys) | 373 | 129 | p95 189 | 199 | 0 |

Order creation is the slowest because every order for one ticket type serialises on that row's lock; that is the price of never overselling, and still well under the 500 ms target.

**Contention checks** (run against Docker, all pass):

| Scenario | Result |
|---|---|
| 100 concurrent orders on quantity 10 | 10 x 201, 90 x 409 `sold_out`, 10 units held in the DB |
| 50 concurrent orders `[A,B]` and `[B,A]` | 50 x 201, no deadlocks |
| 20 concurrent pays of one order | 1 x 200, 1 ledger entry |
| 20 concurrent check-ins of one code | 1 x 200, 19 x 409 |
| 10 concurrent requests, same idempotency key | 1 order, 10 identical responses |
| Concurrent buys and refunds | ledger gross, refunded and net equal the DB sums |
| Two owners demote each other | 1 x 200, 1 x 409 `last_owner`, one owner left |
| Concurrent team moves A under B and B under A | 1 x 200, 1 x 400 `team_cycle`, no cycle |
| 4 webhook workers on the same rows | each event delivered once (test H7) |

**Fixed by the load pass**: LOAD-1, `webhook_deliveries.webhook_event_id` had no index although it cascades from `webhook_events`; deleting a webhook with 10,000 events took 5,572 ms inside the API request, and 86 ms with the index (migration 006).

## Security

What is covered, and the test that proves it. Attacker pass on 2026-12-05: 2,132 hostile requests across every route found no 500, no leaked internals and no cross-tenant access.

| Area | How it is handled | Tests |
|---|---|---|
| Authentication | Bearer tokens are 32 random bytes; only their SHA-256 is stored. Missing, malformed, unknown, revoked and expired (24 h) tokens are 401. Passwords use scrypt (D7); login failures look the same for known and unknown emails, with a per-email rate limit (429). | `auth.test.ts` A1-A9, SEC-4 |
| Authorization and IDOR | Every org route loads the caller's membership first. Non-members and events the caller can't see (Addendum A teams) are 404, so IDs from other tenants reveal nothing. Role checks give 403, and team operations re-check the role under the row lock. Buyers see only their own orders and tickets. | `orgs`, `team-access`, `precedence`, per-phase AD9 tests |
| Input validation | Hand-written validators on every route: types, lengths, ranges, a strict ID pattern (malformed IDs are 404, never reach SQL), unknown fields are 400 (no mass assignment of `id`, `role`, `status`, `owner_id`, timestamps). JSON bodies are capped at 1 MB and parsed with prototype-pollution protection; NUL bytes are rejected. | SEC-4, per-route 400 tests |
| SQL injection | Parameterized queries only; `LIKE` search escapes `%`, `_` and `\`. Injection strings are stored and searched as plain text. | SEC-4, AT2 |
| Error leakage | One error handler maps everything to `{"error":{"code","message"}}`; anything unexpected is a generic 500 logged server-side. No stack traces, SQL or paths in responses. | SEC-4, C-tests |
| XSS and content sniffing | There is no HTML UI. Every response carries `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`; authenticated responses are `Cache-Control: no-store`. Cover images are PNG/JPEG by magic bytes only and served with their detected type. | SEC-2, CV2 |
| CSV injection | Export prefixes `'` to cells (and after `;`/tab) that start with `= + - @`, tab or CR; RFC 4180 quoting. Imported names are stored verbatim and neutralised only on export. | CX1-CX2 |
| Uploads and path traversal | Files are never written to disk; filenames are ignored. Multipart is enabled only on the import and cover routes, one file part, 1 MB and 5 MB limits (413), small field limits. | CI6, CV3 |
| SSRF (webhooks) | http/https only. Every address the host resolves to must be public unicast: loopback, private, link-local, CGNAT, multicast, IPv4-mapped and IPv4-compatible IPv6, IPv6 outside 2000::/3, and cloud metadata (169.254.169.254, 168.63.129.16) are refused at registration and again at delivery. Delivery connects only to the checked address and never follows redirects. DNS runs off the libuv thread pool with a deadline. | H9, SEC-1 |
| Secrets | Webhook secrets are shown once at creation and never listed; the logger redacts authorization headers, passwords, card numbers, secrets and tokens. No credentials are committed: compose has dev-only defaults, and a grep of the tree and history for keys and private keys is clean. | H1, C12 |
| Denial of service | Body and upload size limits; a 30 s request timeout (408) stops slow-body clients; webhook delivery is a fair bounded pool; the cover GET uses ETag/304 and an in-memory cache; list endpoints are paginated with a capped `limit`. | SEC-3, H5/H7, CV4 |

Known gaps: no rate limit on registration or on write routes other than login; the rate limiter is per process.

## Key decisions

Every judgment call is in [`DECISIONS.md`](../DECISIONS.md) (D1–D94). The ones that shape the system:

| Decision | Where |
|---|---|
| Error precedence 401 -> 404 -> 403 -> 400 -> 409, bodies parsed but checked only after the guards | D2, D3, D33 |
| One global lock order; nothing that locks an event may first lock the org | D38, D58, D61, invariant 3 |
| Insert-first idempotency keyed by (user, scope, key); concurrent duplicates wait and replay one response | D17, D62 |
| Stock computed from tickets and live holds, never a counter; holds lapse at `expires_at`; waitlist reserves units | D19, D74 |
| Waitlist promotion: one batched helper, run wherever units are freed | D25, D70, D71, D75 |
| `access.ts` is the single visibility rule for teams; hidden events are 404 | D55, D57, D59, D72 |
| Webhooks: transactional outbox, leased fair delivery pool, SSRF checks with a pinned address | D80–D88, D93 |
| CSV export neutralises formulas; import stores names verbatim | D30, D77, D79, D89, D90 |
| Covers live in Postgres with ETag/304 and an in-memory cache | D91–D92 |
| Security headers on every response; 30 s request timeout | D93 |

## Key tradeoffs
| Choice | Gain | Cost |
|---|---|---|
| Plain SQL, no ORM | Explicit locks and lock order | More hand-written SQL |
| Row locks over optimistic retries | No oversell, no double pay, simple to reason about | Hot ticket types serialize writes |
| Lazy expiry + sweeper | Exact behaviour at the deadline | Every read path must apply the `expires_at` rule |
| Outbox in Postgres | Webhooks never lost or doubled across restarts; API never waits on them | Delivery delay of one worker tick |
| In-process workers | One container, `docker compose up` only | Workers scale with the app, not separately |
| Covers in Postgres, not object storage | One volume, transactional replace, no extra service | Bytes cross the DB connection; mitigated by ETag/304 and a 64 MB cache |
| Hand-written validators, no schema library | Exact error precedence (401 -> 404 -> 403 -> 400) and messages | More code per route |

## Change requests

**Addendum A: Teams** (received mid-event, handled with `/hk-change` as AD1–AD12):

- New tables `teams` and `team_memberships` and a nullable `events.team_id` (migration 003); no existing column changed.
- Visibility moved into one module, `services/access.ts`, used by every event route (events, ticket types, orders, refunds, waitlist, check-in, attendees, CSV, import, covers, webhooks, ledger): staff in teams see only their subtree's events, and anything else is 404 exactly like a missing row.
- Team leads gained narrow powers on existing routes: manage their subtree, read the ledger for events they lead, own webhooks that receive only their events (AD12, migration 005).
- Concurrency: every tree or membership change locks the org row (D58), and role checks are repeated under that lock (D59). Concurrent A-under-B / B-under-A moves give one 200 and one `team_cycle`.
- Phases built after the addendum (waitlist, check-in, webhooks, covers, import) were written against `access.ts` from the start.

## Known limits

- Rate limiting covers login only (10 failures per email per minute); registration and write routes are unlimited, and the limiter state is per database, not per client IP.
- Workers run inside the app process; several app replicas would each run them (safe thanks to `SKIP LOCKED`, but not tuned for it).
- Order creation for one ticket type serialises on its row lock (about 370 orders/s on a laptop); that is the cost of never overselling.
- Cover images are stored in Postgres and capped at 5 MB; the cover cache is per process.
- Webhook URLs whose host does not resolve are rejected at registration, even though delivery re-checks the address anyway.
- In CSV import, a row of only spaces or commas is reported as an error rather than skipped.
- Ledger pagination uses each entry's creation time; a page and the summary are read in separate snapshots.
