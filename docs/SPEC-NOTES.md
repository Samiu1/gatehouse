# Gatehouse: Final Spec Sheet

**Source of truth:** `SPEC.md` (official build spec) plus released addenda. If this sheet and SPEC.md disagree, SPEC.md wins: fix this sheet immediately.

**Event window:** Sat Dec 5, 2026, 10:45 AM to 7:00 PM ET. Commits after 7:00 PM are ignored. First commit must be after 10:45 AM.

**Submission:** public GitHub repo, link emailed to pierresarrailh@gmail.com with your name in the subject, before 7:00 PM. Repo root must contain `docker-compose.yml`, `README.md`, `HARNESS.md` (plus the harness files), `DECISIONS.md`.

**How the agent uses this file**
- Build phases in order, requirements in order inside each phase. `/hk-story <IDs>` per group, for example `/hk-story A1-A9`.
- Every GOTCHA needs a test.
- Every judgment call is already in `DECISIONS.md`. New ones get added there.
- Update Status as you go: Todo, Done, Cut.

---

## 1. Scoring and strategy

| Category | Pts | Scored on | Rule for us |
|---|---|---|---|
| Hidden tests | 40 | % of functional tests passed, addenda included | Exact contract: status codes, error codes, field names, Z dates, pagination |
| Security | 25 | Starts at 25. Critical -8, high -4, medium -2, low -1 | A half-built insecure feature costs more than cutting it. Security breaks ties. |
| Load correctness | 15 | Oversell, double pay, double check-in, ledger balance | Postgres row locks, one transaction per invariant |
| Architecture and docs | 10 | Structure, own tests, README, HARNESS, DECISIONS | Thin routes, services, one serializer module, live DECISIONS.md |
| Speed | 10 | Earlier final commit, only if 80%+ hidden tests pass | Not a goal. Correctness first. |

### Timebox (adjust start to now)

| Time (ET) | Work | Rule |
|---|---|---|
| Now to 12:15 | Phase 0: skeleton and contract | Don't move on until `/api/health` works from a fresh clone. Push. |
| 12:15 to 1:15 | Phase 1 Auth, Phase 2 Orgs and members | |
| 1:15 to 2:00 | Phase 3 Events and ticket types | |
| 2:00 to 3:15 | Phase 4 Orders, idempotency, payments, expiry, with the release helper | Most important block |
| 3:15 to 4:30 | Phase 5 Refunds, ledger, cancellation, Phase 6 Waitlist | |
| 4:30 to 5:00 | Phase 7 Check-in, attendees, CSV export | |
| 5:00 to 5:45 | Phase 8 Webhooks | If SSRF plus DNS pinning are not done and tested by 5:45, remove the webhook routes |
| Spare time only | Phase 9 Covers, then Phase 10 CSV import | Cut if behind |
| 5:45 to 6:30 | Phase 11: security and concurrency checklist, docs, clean boot | Feature freeze at 5:45 |
| 6:30 | Final push, confirm public, email sent | |
| When an addendum drops | `/hk-change` immediately | Never batch addenda |

---

## 2. Architecture

**Stack:** Node 20, TypeScript, Fastify, PostgreSQL 16 (`pg` pool, plain SQL, no ORM), luxon, ipaddr.js, csv-parse, undici, @fastify/multipart, Vitest.

```
src/
  config.ts          env only: PORT, DATABASE_URL, CURSOR_SECRET, ORDER_HOLD_SECONDS,
                     WEBHOOK_RETRY_BASE_SECONDS, WEBHOOK_ALLOWED_HOSTS
  db/pool.ts         pg.Pool + withTx(fn)
  db/migrate.ts      forward-only runner for migrations/*.sql, tracked in schema_migrations
  http/errors.ts     AppError + exact status/code registry
  http/pagination.ts HMAC-signed keyset cursors, scoped per endpoint
  http/auth.ts       onRequest bearer extraction + session lookup
  http/guards.ts     401 -> 404 -> 403 loaders for the parent chain
  http/validate.ts   validators called INSIDE handlers after guards
  http/serializers.ts  the only place API and webhook JSON shapes are built
  services/inventory.ts    remaining(), expireOverdue(), releaseInventoryAndPromoteWaitlist()
  services/idempotency.ts  insert-first replay engine
  services/webhooks.ts     outbox writer, SSRF checks, pinned delivery
  routes/            thin route plugins per domain
  workers/expiry.ts   sweeper every 1 to 2 s
  workers/webhooks.ts outbox processor (FOR UPDATE SKIP LOCKED)
migrations/001_init.sql, 002_addendum_*.sql
tests/helpers, tests/integration, tests/concurrency
```

### Five invariants (never violate)

1. **Error pipeline per route:** auth (401) -> resource, parent chain and tenant visibility (404) -> role or ownership (403) -> body, query, header validation (400, 413) -> state conflict (409) -> payment (402).
2. **Parent-chain scoping:** every nested route checks the full chain in SQL (`tt.event_id = event.id AND event.org_id = org.id`). Any mismatch is 404, never 403.
3. **Global lock order:** orgs -> events -> ticket_types (by id) -> orders (by id) -> tickets (by id) -> waitlist_entries.
4. **Inventory equation:** `consumed(tt) = count(tickets of tt with status valid or checked_in) + sum(order_items.qty of tt where order.status = 'pending' AND order.expires_at > now())`. `remaining = max(0, quantity - consumed)`.
5. **One release engine:** expiry, cancellation of an order, and refunds all call `releaseInventoryAndPromoteWaitlist(tx, ...)` in the same transaction. Event cancellation releases without promoting.

---

## 3. Schema and indexes

IDs: `crypto.randomBytes(16).toString('base64url')` as TEXT. Every paginated table also has `seq BIGSERIAL` so keyset pagination is stable when timestamps tie.

| Table | Key columns | Indexes |
|---|---|---|
| users | id, seq, email, email_lower, name, password_hash, created_at | UNIQUE(email_lower) |
| sessions | token_hash PK, user_id, expires_at, revoked_at, created_at | (user_id) |
| login_attempts | id, email_lower, created_at | (email_lower, created_at) |
| orgs | id, seq, name, slug, created_at | UNIQUE(slug) |
| memberships | PK(org_id, user_id), seq, role CHECK owner/staff, created_at | (org_id, created_at, seq), (user_id, created_at, seq) |
| events | id, seq, org_id, title, description, timezone, starts_at_local, ends_at_local, starts_at, ends_at, status CHECK draft/published/cancelled, has_cover BOOL, created_at | (org_id, created_at, seq), partial (created_at, seq) WHERE status='published' |
| event_covers | event_id PK FK, mime, bytes BYTEA, updated_at | Separate table: never select bytes in event queries |
| ticket_types | id, seq, event_id, name, price_cents, quantity, max_per_order, sales_start, sales_end, created_at | (event_id, created_at, seq) |
| orders | id, seq, org_id, event_id, user_id, total_cents, status, expires_at, card_last4, created_at | (org_id, created_at, seq), (user_id, created_at, seq), (event_id, status), partial (expires_at) WHERE status='pending' |
| order_items | id, order_id, ticket_type_id, quantity, unit_price_cents | (order_id), (ticket_type_id, order_id) |
| tickets | id, seq, event_id, order_id NULL, ticket_type_id, holder_email, holder_email_lower, holder_name, price_cents, code UNIQUE, status, checked_in_at, created_at | (event_id, created_at, seq), (order_id), (holder_email_lower, created_at, seq), partial (ticket_type_id) WHERE status IN ('valid','checked_in') |
| waitlist_entries | id, seq, ticket_type_id, user_id, created_at, UNIQUE(ticket_type_id, user_id) | (ticket_type_id, created_at, seq) |
| refunds | id, seq, org_id, order_id, ticket_ids TEXT[], amount_cents, created_at | (order_id) |
| ledger_entries | id, seq, org_id, order_id, type CHECK payment/refund, amount_cents, created_at | (org_id, created_at, seq), (org_id, type) INCLUDE (amount_cents) |
| idempotency_keys | PK(user_id, scope, key), request_hash, status_code, response_body JSONB, created_at | (created_at) |
| webhooks | id, seq, org_id, url, events TEXT[], secret, created_at | (org_id, created_at, seq) |
| webhook_events | id PK (payload id), webhook_id FK CASCADE, event_type, payload_json, status pending/delivered/failed, attempts, next_attempt_at, created_at | partial (next_attempt_at) WHERE status='pending' |
| webhook_deliveries | id, seq, webhook_id, webhook_event_id, status_code NULL, created_at | (webhook_id, created_at, seq) |

---

## 4. Error matrix and response shapes

Every non-2xx: `{"error":{"code":"<code>","message":"<detail>"}}`

| Status | Codes (exact) |
|---|---|
| 400 | validation_error, invalid_local_time, invalid_card, max_per_order_exceeded, unsupported_media_type |
| 401 | unauthenticated |
| 402 | payment_declined |
| 403 | forbidden |
| 404 | not_found |
| 409 | email_taken, slug_taken, already_member, last_owner, no_ticket_types, event_cancelled, quantity_below_sold, sold_out, sales_closed, idempotency_conflict, invalid_order_state, already_refunded, ticket_checked_in, not_sold_out, already_on_waitlist, already_checked_in, ticket_void |
| 413 | payload_too_large |
| 429 | rate_limited |

Never return 415, 422 or 500 for client errors. Fastify 415 -> 400 validation_error. Fastify 413 -> 413 payload_too_large. Bad JSON -> deferred 400 validation_error (after 401, 404, 403).

**Response shapes** (all built in serializers.ts, snake_case, timestamps via `toISOString()`):

| Object | Fields |
|---|---|
| user | id, email, name, created_at |
| org | id, name, slug, created_at (+ `role` in GET /api/orgs list) |
| member | {user, role} |
| event | id, org_id, title, description, timezone, starts_at_local, ends_at_local, starts_at, ends_at, status, cover_url, created_at |
| ticket_type | id, event_id, name, price_cents, quantity, remaining, max_per_order, sales_start, sales_end, created_at |
| order | id, user_id, event_id, items [{ticket_type_id, quantity, unit_price_cents}], total_cents, status, expires_at, card_last4, created_at |
| ticket | id, order_id, event_id, ticket_type_id, holder_email, holder_name, code, status, checked_in_at, created_at |
| refund | id, order_id, ticket_ids, amount_cents, created_at |
| ledger entry | id, order_id, type, amount_cents, created_at |
| webhook | id, url, events, created_at (secret only in the create response) |
| delivery | id, webhook_event_id, event_type, status_code, created_at |

Order status shown as `expired` whenever `status = 'pending' AND expires_at <= now()`, even before the sweeper runs.

---

## Phase 0: Runtime contract and skeleton (gate)

| ID | Requirement | Status |
|---|---|---|
| C1 | `docker compose up` from root starts everything. No `.env`, no manual steps. Named Postgres volume survives `docker compose restart`. `down -v` then `up` resets cleanly. | Done |
| C2 | Port 8080. All routes under `/api`. | Done |
| C3 | `GET /api/health` returns `200 {"status":"ok"}` only after migrations finish and `SELECT 1` succeeds. Ready within 60 s. | Done |
| C4 | Compose sets `ORDER_HOLD_SECONDS=600`, `WEBHOOK_RETRY_BASE_SECONDS=2`, `WEBHOOK_ALLOWED_HOSTS=` (empty), DB vars, `CURSOR_SECRET`. No hardcoded credentials in code. | Done |
| C5 | Every non-2xx uses the error format with spec codes, including unknown routes (404), framework errors and crashes. | Done |
| C6 | Malformed JSON, wrong types, huge strings, unexpected fields never cause 500. Unknown body fields return 400 validation_error (D33). JSON body limit 1 MB (413). | Done |
| C7 | Money in integer cents. Timestamps end in `Z` via `toISOString()`. | Done |
| C8 | Opaque random text IDs. Unknown or malformed path IDs return 404, never a cast error. | Done |
| C9 | Lists: `limit` default 50, over 100 clamped to 100, under 1 or non-integer is 400. Signed `cursor`; forged or other-endpoint cursor is 400. `{items, next_cursor}`, oldest first. | Done |
| C10 | Precedence 401 -> 404 -> 403 -> 400 -> 409. 402 after 409 on pay. 413 after 403 on uploads. | Done |
| C11 | Cross-tenant always 404. | Done |
| C12 | No secrets in logs or responses. Pino redact `req.headers.authorization`, `*.password`, `*.card_number`, `*.secret`, `*.token`. | Done |

**GOTCHAS**
- **Empty JSON body:** override the `application/json` parser so an empty body returns `{}` (bodyless POSTs: publish, cancel, logout, waitlist, pay retries).
- **Deferred parse errors:** the parser stores `req.bodyParseError` instead of throwing. Handlers throw 400 after guards run.
- **Cursor:** `base64url(JSON{scope, created_at, seq}) + "." + HMAC_SHA256(CURSOR_SECRET)`. `scope` includes endpoint and parent ids (for example `org_orders:<orgId>`). Mismatch or bad HMAC is 400.
- **Keyset:** `WHERE (created_at, seq) > ($1, $2) ORDER BY created_at, seq LIMIT limit + 1`. Never OFFSET.
- **Uploads:** run 401, 404, 403 in `preHandler` before reading the multipart stream.

---

## Phase 1: Auth

| ID | Requirement | Status |
|---|---|---|
| A1 | `POST /api/auth/register` (email, password, name) -> `201 {user, token}`. | Done |
| A2 | Password 10 to 1,024 chars, else 400. Stored with `crypto.scrypt` (N=16384, r=8, p=1, 16-byte salt, 64-byte key). | Done |
| A3 | Email unique case-insensitive via `email_lower`. Duplicate -> 409 email_taken. | Done |
| A4 | `POST /api/auth/login` -> `200 {user, token}`. Failure -> 401 unauthenticated, message always "Invalid email or password". | Done |
| A5 | When failed logins for that email in the last 60 s are **more than 10** (11 or more), return 429 rate_limited, even with the right password. Attempts 1 to 11 with a wrong password return 401. | Done |
| A6 | Token = `randomBytes(32)` base64url, stored SHA-256 hashed in sessions, 24 h expiry. `POST /api/auth/logout` -> 204, revokes that token only. | Done |
| A7 | `GET /api/me` -> `200 {user}`. | Done |
| A8 | `user` never includes password_hash or tokens. | Done |
| A9 | Missing, malformed, expired or revoked bearer -> 401 unauthenticated. | Done |

**GOTCHAS**
- **Rate limit order:** validate body types (400), count failures in `login_attempts` for the last 60 s, return 429 if more than 10, only then verify the password. Insert a row on each failure.
- **Enumeration:** unknown email still runs scrypt against a dummy hash. Same message, similar timing. `timingSafeEqual` for comparisons.
- Test: two 80-character passwords that differ only at character 75 must not both work.

---

## Phase 2: Orgs and members

| ID | Requirement | Status |
|---|---|---|
| M1 | `POST /api/orgs` (name, slug) -> `201 {org}`, creator becomes owner. | Done |
| M2 | Slug `^[a-z0-9-]{3,40}$` (uppercase -> 400). Duplicate -> 409 slug_taken. Name 1 to 200. | Done |
| M3 | `GET /api/orgs` -> paginated orgs the caller belongs to, each with `role`. | Done |
| M4 | `GET /api/orgs/{orgId}` (member) -> `200 {org}`. Non-member -> 404. | Done |
| M5 | `GET /api/orgs/{orgId}/members` (member) -> paginated `{user, role}`. | Done |
| M6 | `POST .../members` (owner) with email, role -> `201 {user, role}`. No such user -> 404. Already member -> 409 already_member. Bad role -> 400. | Done |
| M7 | `PATCH .../members/{userId}` (owner) with role -> `200 {user, role}`. Not a member -> 404. | Done |
| M8 | `DELETE .../members/{userId}` (owner) -> 204. Not a member -> 404. | Done |
| M9 | At least one owner always. Last owner removed or demoted -> 409 last_owner, including concurrent mutual demotion. | Done |
| M10 | Staff on owner-only routes -> 403. Non-member on any org route -> 404. | Done |

**GOTCHAS**
- **Mutual demotion:** every member PATCH or DELETE starts with `SELECT id FROM orgs WHERE id=$1 FOR UPDATE`, then counts owners.
- **404 before 403 on PATCH/DELETE:** caller is a member (else 404) -> target is a member (else 404) -> caller is owner (else 403) -> body (400) -> last_owner (409).

---

## Phase 3: Events and ticket types

| ID | Requirement | Status |
|---|---|---|
| E1 | `POST /api/orgs/{orgId}/events` (owner, staff) with title, description, timezone, starts_at_local, ends_at_local -> `201 {event}`, status draft. Title 1 to 200, description 0 to 5,000. | Done |
| E2 | Timezone valid IANA (`IANAZone.isValidZone`), else 400 validation_error. | Done |
| E3 | Local format `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$`, no offset. Returned exactly as sent. Response also has UTC `starts_at`, `ends_at`. | Done |
| E4 | DST gap (for example `2027-03-14T02:30` in America/Toronto) -> 400 invalid_local_time. | Done |
| E5 | DST overlap (`2027-11-07T01:30` in America/Toronto) -> earlier occurrence, `2027-11-07T05:30:00.000Z`. | Done |
| E6 | ends_at after starts_at, else 400. | Done |
| E7 | `GET .../events` (member) -> paginated, all statuses. `GET .../events/{eventId}` -> `200 {event, ticket_types}`. | Done |
| E8 | PATCH changes only sent fields. Re-validate time zone and times on merged values. | Done |
| E9 | Publish (owner, staff): no ticket types -> 409 no_ticket_types. Already published -> 200 no-op. | Done |
| E10 | Edit, publish, cancel, or ticket type add/edit on a cancelled event -> 409 event_cancelled. | Done |
| E11 | `GET /api/events` (public) -> published only. `?org={slug}` filters; unknown slug -> empty list. | Done |
| E12 | `GET /api/events/{eventId}` (public) -> published only, else 404. | Done |
| T1 | `POST .../ticket-types` (owner, staff) -> `201 {ticket_type}`. Name 1 to 200. | Done |
| T2 | Strict integers: price_cents 0 to 100,000,000; quantity 1 to 1,000,000; max_per_order 1 to 1,000, default 10. Floats and numeric strings -> 400. | Done |
| T3 | sales_start, sales_end optional UTC timestamps. sales_start >= sales_end -> 400. Sales always close at starts_at. | Done |
| T4 | `remaining` from the inventory equation. | Done |
| T5 | Lowering quantity below consumed -> 409 quantity_below_sold. | Done |
| T6 | No event delete route. | Done |

**GOTCHAS**
- **DST:** `DateTime.fromISO(local, {zone})`. If any of year, month, day, hour, minute, second differ from the input, the time didn't exist -> 400 invalid_local_time. Test both Toronto dates above.
- **400 before 409:** bad body on a cancelled event -> 400.
- **Quantity race:** lock the ticket type `FOR UPDATE`, expire overdue holds, then compare.

---

## Phase 4: Orders, idempotency, payments, expiry (most points)

| ID | Requirement | Status |
|---|---|---|
| O1 | `POST /api/events/{eventId}/orders` (auth) with `items` + `Idempotency-Key` -> `201 {order, tickets}`. | Done |
| O2 | Published events only. Draft, cancelled, unknown -> 404. | Done |
| O3 | Ticket type not in this event -> 400. Empty items, non-integer or non-positive quantity -> 400. | Done |
| O4 | Merge lines per ticket type. Merged total > max_per_order -> 400 max_per_order_exceeded. | Done |
| O5 | Outside `[sales_start, min(sales_end, starts_at))` -> 409 sales_closed. Checked before sold_out. | Done |
| O6 | All or nothing. Any line short -> 409 sold_out, nothing held. | Done |
| O7 | Never oversell. | Done |
| O8 | Total > 0: pending, holds for ORDER_HOLD_SECONDS, `expires_at`, `tickets: []`. | Done |
| O9 | Total 0: paid immediately, tickets issued, no ledger entry, fires order.paid. | Done (order.paid webhook lands with W1-W6) |
| I1 | Key required, `^[\x20-\x7E]{1,255}$`, else 400. Per user, kept 24 h or more. | Done |
| I2 | Same key, same normalized body (lines merged and sorted, plus event id) -> original status and body, nothing new created. | Done |
| I3 | Same key, different body -> 409 idempotency_conflict. | Done |
| I4 | Failed requests (any 4xx including sold_out) don't consume the key. | Done |
| I5 | Concurrent same key -> exactly one order. | Done |
| P1 | `POST /api/orders/{orderId}/pay` (buyer) with card_number. `4242424242424242` -> `200 {order, tickets}`. `4000000000000002` -> 402 payment_declined, stays pending. Else 400 invalid_card. | Done |
| P2 | Not pending or past expires_at -> 409 invalid_order_state. Concurrent pay never charges twice. | Done |
| P3 | Success: one payment ledger entry for total_cents, one ticket per unit with price_cents snapshot, fires order.paid. | Done (order.paid webhook lands with W1-W6) |
| P4 | Never store or log the full card. Store card_last4. | Done |
| P5 | Ticket code `randomBytes(24)` base64url. holder_email and holder_name default to the buyer. | Done |
| X1 | Past expires_at -> expired, inventory released (waitlist first). Pay or cancel after expires_at -> 409 even before the sweeper runs. | Done (waitlist promotion lands with Phase 6) |
| X2 | `POST /api/orders/{orderId}/cancel` (buyer) on unexpired pending -> `200 {order}`, releases inventory (waitlist first). Else 409 invalid_order_state. | Done |
| V1 | `GET /api/orders/{orderId}`: buyer or org member of the event -> `200 {order, tickets}`, else 404. | Done |
| V2 | Pay or cancel by org member who isn't the buyer -> 403. Anyone else -> 404. | Done |
| V3 | `GET /api/me/orders`, `GET /api/me/tickets` (holder_email_lower = caller email_lower), `GET /api/orgs/{orgId}/orders` (owner, staff). All paginated. | Done |

**GOTCHAS**
- **Idempotency (insert first):** in the transaction, `request_hash = sha256(canonical json)`, then `INSERT INTO idempotency_keys ... ON CONFLICT DO NOTHING RETURNING key`. A concurrent request blocks on the unique index until the first commits or rolls back. 0 rows: read the stored row; hash differs -> 409, else replay status and body. 1 row: do the work, store status and body before commit. Any error rolls back the key too.
- **Order transaction:** lock event `FOR KEY SHARE` (status published) -> lock ticket types `ORDER BY id FOR UPDATE` -> `expireOverdue` for those ticket types (which promotes waitlists) -> check sales window -> check remaining per line -> insert order, items (and tickets plus outbox if free).
- **Pay:** validate card format first (400 beats 409) -> lock order `FOR UPDATE` -> if pending and expired, expire it, release, commit, return 409 -> not pending -> 409 -> decline card -> 402 -> success card: paid, tickets, ledger, outbox in one transaction.
- **Replay:** returns the original response even if the order has since changed.

---

## Phase 5: Refunds, ledger, event cancellation

| ID | Requirement | Status |
|---|---|---|
| R1 | `POST /api/orgs/{orgId}/orders/{orderId}/refunds` (owner; staff -> 403; other org's order -> 404) with ticket_ids + Idempotency-Key -> `201 {refund, order}`. | Done |
| R2 | Order must be paid or partially_refunded, else 409 invalid_order_state. | Done |
| R3 | Amount = sum of price_cents paid. Tickets void. Inventory released (waitlist first). | Done |
| R4 | All void -> refunded, else partially_refunded. | Done |
| R5 | Empty or duplicate ticket_ids -> 400. Order not refundable -> 409 invalid_order_state, then ticket from another order -> 400, then already void -> 409 already_refunded, then checked in -> 409 ticket_checked_in (D66). Any failure -> nothing refunded. | Done |
| R6 | Idempotent (scope refund, sorted ticket_ids). | Done |
| R7 | One refund ledger entry (if amount > 0), fires order.refunded. | Done |
| L1 | `GET /api/orgs/{orgId}/ledger` (owner) -> `{items, next_cursor, summary: {gross_cents, refunded_cents, net_cents}}`. Summary covers the whole org. | Done |
| L2 | Append-only. Never update or delete. | Done (DB trigger) |
| L3 | gross = every order ever paid. refunded = every ticket voided by refund or cancellation. net = gross - refunded. Holds under concurrency. | Done |
| X3 | `POST .../events/{eventId}/cancel` (owner; staff -> 403). Already cancelled -> 409 event_cancelled. Void all non-void tickets (checked-in and comp too). Refund paid ones: one ledger entry and one order.refunded per affected paid order. Cancel pending orders. Clear the waitlist with no promotions. Set cancelled. Fire event.cancelled. Works on drafts and started events. | Done |

**GOTCHAS**
- **Cancel lock:** lock event `FOR UPDATE` first. Orders, pay, check-in take `FOR KEY SHARE` on the event, so nothing races cancellation.
- **Summary:** one `SUM ... FILTER` query over the covering index. Never sum in JS.
- **Zero-price:** comp and free tickets are voided, free orders become refunded, no zero ledger entries.

- **Addendum A:** AD9 (refund route 404 for events the caller can't see), AD10 (ledger list and summary filtered), AD11 (leads refund and view the ledger for events they lead; non-lead staff 403). Event cancel (X3) also uses AD9.
---

## Phase 6: Waitlist

| ID | Requirement | Status |
|---|---|---|
| W1 | `POST /api/events/{eventId}/ticket-types/{ttId}/waitlist` (auth) -> `201 {position}`. Unpublished -> 404. Started -> 409 sales_closed. remaining > 0 -> 409 not_sold_out. Duplicate -> 409 already_on_waitlist. | Done |
| W2 | Positions 1-based, FIFO, computed at read time. | Done |
| W3 | `DELETE .../waitlist` -> 204 (404 if not on list). `GET .../waitlist/me` -> `200 {position}` (404 if not on list). | Done |
| W4 | Each released unit promotes the first person in the same transaction: remove entry, create 1-ticket pending order with ORDER_HOLD_SECONDS (paid plus ticket if price 0), fire waitlist.promoted (plus order.paid if free). | Done |
| W5 | A promoted order that expires or is cancelled promotes the next person (same helper). | Done |
| W6 | Public sale only gets units when the waitlist is empty. Promotion only while the event is published and not started. | Done |

**GOTCHAS**
- Position: `COUNT(*) + 1 WHERE ticket_type_id = $1 AND (created_at, seq) < (mine)`.
- On join: lock the ticket type, expire overdue holds first, then check remaining.
- Promoted orders skip max_per_order and the idempotency key.

- **Addendum A:** none for the attendee-facing waitlist routes (public and buyer routes are unaffected). Promotion must not depend on the caller's teams.
---

## Phase 7: Check-in, attendees, CSV export

| ID | Requirement | Status |
|---|---|---|
| K1 | `POST /api/orgs/{orgId}/events/{eventId}/check-in` (owner, staff) with code -> `200 {ticket}` checked_in with checked_in_at. Fires ticket.checked_in. | Done |
| K2 | Second check-in -> 409 already_checked_in. Two at once -> exactly one 200. | Done |
| K3 | Void -> 409 ticket_void. Unknown code or other event -> 404. | Done |
| AT1 | `GET .../attendees` (owner, staff) -> paginated tickets, all statuses, holder info, no codes. | Done |
| AT2 | `?q=` case-insensitive substring of holder name or email. `%` and `_` literal. | Done |
| CX1 | `GET .../attendees.csv` (owner, staff) -> `200 text/csv`, header `ticket_id,email,name,ticket_type,status,checked_in_at`, every ticket in every status. | Done |
| CX2 | Safe in Excel and Sheets whatever was typed. | Done |

**GOTCHAS**
- **Check-in:** `UPDATE tickets SET status='checked_in', checked_in_at=now() WHERE code=$1 AND event_id=$2 AND status='valid' RETURNING *`. Zero rows: look up status for 404, already_checked_in or ticket_void.
- **Wildcards:** `q.replace(/[\\%_]/g, '\\$&')`, then `ILIKE '%' || $1 || '%' ESCAPE '\'` on name or email.
- **CSV injection:** if a cell starts with `=`, `+`, `-`, `@` (after leading spaces) or with tab, CR or LF, prefix `'`. Quote fields per RFC 4180 (double `"`).

- **Addendum A:** AD9 (check-in, attendees and CSV export 404 for events the caller can't see), AD10 (attendee list and CSV export filtered).
---

## Phase 8: Webhooks (fully secure or removed at 5:45)

| ID | Requirement | Status |
|---|---|---|
| H1 | `POST /api/orgs/{orgId}/webhooks` (owner) with url, events -> `201 {webhook, secret}`. GET lists without secrets. DELETE -> 204. URL up to 2,048 chars. | Done |
| H2 | events from: order.paid, order.refunded, ticket.checked_in, waitlist.promoted, event.cancelled. Empty or unknown -> 400. | Done |
| H3 | Body `{id, type, created_at, data}`. id stable across retries. No ticket codes anywhere. | Done |
| H4 | `X-Gatehouse-Timestamp` (Unix seconds), `X-Gatehouse-Signature: sha256=<hex>` of `timestamp + "." + raw_body` with the secret. | Done |
| H5 | Async outbox, written in the triggering transaction. Never slows the API. | Done |
| H6 | 5 s timeout, `redirect: 'manual'`, any 3xx or non-2xx or timeout fails. Max 5 attempts, wait `BASE * 2^(attempt-1)` after each failure. | Done |
| H7 | Exactly one logical delivery per subscribed webhook, across concurrency and restarts. | Done |
| H8 | `GET .../webhooks/{id}/deliveries` (owner) -> paginated attempts with status_code (null if none) and created_at. | Done |
| H9 | http/https only. Non-public IPs blocked at registration and delivery, unless hostname exactly matches WEBHOOK_ALLOWED_HOSTS (case-insensitive). | Done |

**GOTCHAS**
- **SSRF:** parse with `new URL`. If the hostname isn't allowed, resolve all addresses (`dns.lookup(host, {all: true})`). Unwrap IPv4-mapped IPv6. Every address must have `ipaddr.range() === 'unicast'`, otherwise reject. Test: `127.0.0.1`, `[::1]`, `[::ffff:127.0.0.1]`, `169.254.169.254`, `2130706433`, `0x7f.1`, `0.0.0.0`, `10.0.0.1`, `100.64.0.1`, `file:///etc/passwd`.
- **DNS pinning:** deliver through an undici Agent whose `connect.lookup` returns the already-checked IP.
- **Codes:** serialize payloads through `stripTicketCodes`. Test that no code appears in any payload.

- **Addendum A:** AD12 (created_by and scope fixed at creation; lead webhooks fire only for events the creator leads at fire time; leads see and delete only their own webhooks and deliveries, others 404), AD8 (leadsEvent at fire time).
---

## Phase 9: Cover images (spare time)

| ID | Requirement | Status |
|---|---|---|
| CV1 | `PUT .../cover` (owner, staff), multipart field `file` -> `200 {cover_url}`. Replaces the old cover. | Done |
| CV2 | PNG (`89 50 4E 47 0D 0A 1A 0A`) or JPEG (`FF D8 FF`) by magic bytes only. Else 400 unsupported_media_type. | Done |
| CV3 | Over 5,242,880 bytes -> 413. | Done |
| CV4 | `GET /api/events/{eventId}/cover` (public, published only) -> bytes with detected Content-Type and `X-Content-Type-Options: nosniff`. Else 404 JSON. | Done |

GOTCHA: test an SVG renamed `.png` with `Content-Type: image/png` -> 400.

- **Addendum A:** AD9 (cover upload 404 for events the caller can't see; public cover GET unaffected).
---

## Phase 10: CSV import (spare time, cut first)

| ID | Requirement | Status |
|---|---|---|
| CI1 | `POST .../attendees/import` (owner, staff), multipart `file` -> `200 {imported, errors}`. Missing file or required headers -> 400. Cancelled event -> 409 event_cancelled. | Done |
| CI2 | UTF-8, strip BOM, header `email,name,ticket_type` (ticket type by name). | Done |
| CI3 | Valid row -> one comp ticket (price 0, no order, no ledger). | Done |
| CI4 | Invalid rows skipped as `errors: [{row, reason}]`, row counts data rows from 1. | Done |
| CI5 | Valid rows exceed remaining for any type -> 409 sold_out, nothing created. | Done |
| CI6 | Over 1,048,576 bytes or over 1,000 rows -> 413. | Done |

GOTCHA: same locking as orders (ticket types by id, expire holds first) in one transaction. Store names verbatim; sanitize only on export.

- **Addendum A:** AD9 (CSV import 404 for events the caller can't see).
---

## Phase 11: Verify and ship

| ID | Requirement | Status |
|---|---|---|
| N1 | p95 < 500 ms at 50 clients on: public event list and detail, order detail, org orders, attendees, ledger, order creation. One quick autocannon run. | Done (p99 <= 44 ms reads, p95 189 ms order create; see ARCHITECTURE) |
| N2 | Indexes as in Section 3. No N+1. Remaining for event lists in one batched query. | Done (LOAD-1 cascade index added) |
| N3 | `/hk-security` on every route. `npm audit --omit=dev`. No global rate limits. | Done (/hk-security; npm audit 0 vulnerabilities) |
| N4 | Root README.md: architecture, how to run tests, known limitations. | Done (README.md: summary, quick start, API table, tests, structure, limits) |
| N5 | Root HARNESS.md describes the agent setup and where harness files live. Files committed. | Done (root HARNESS.md; harness files in .claude/, CLAUDE.md, scripts/) |
| N6 | Root DECISIONS.md complete. | Done (D1-D94) |
| N7 | `docker compose down -v && docker compose up --build` -> health 200 in < 60 s. Restart keeps data. Repo public. Emailed. | Done except the email (hk-ship on 7030cd0: fresh clone healthy in 10 s, smoke 25/25, restart keeps data, repo public) |

### Must-pass checks before final push

Concurrency (15 pts):
- [x] 100 concurrent orders on quantity 10 -> exactly 10 x 201, 90 x 409 sold_out
- [x] 50 concurrent orders [A, B] and [B, A] -> no deadlock errors
- [x] 20 concurrent pays -> 1 x 200, 1 ledger entry
- [x] 20 concurrent check-ins -> 1 x 200
- [x] 2 owners demote each other at once -> 1 succeeds, 1 gets 409 last_owner
- [x] 10 concurrent same idempotency key -> 1 order, identical responses
- [x] Ledger: gross, refunded, net match after concurrent buys and refunds

Security (25 pts):
- [x] Cross-tenant: mixing org A's ids with org B's resources -> 404 everywhere
- [x] Precedence: no auth + bad body -> 401; non-member + bad body -> 404; staff on owner route + bad body -> 403
- [x] SSRF list above -> all 400; redirect not followed
- [x] CSV export with `=HYPERLINK(...)`, `+`, `-`, `@`, tab -> all prefixed
- [x] `?q=%` and `?q=_` match literally
- [x] SVG as .png -> 400; oversized cover and CSV -> 413
- [x] No password, token, secret, full card or ticket code in logs or webhook payloads
- [x] Revoked token -> 401; 12th login after 11 failures -> 429

- [x] Addendum A: concurrent A->B / B->A team moves (one 200, one team_cycle, no cycle); depth 5 limit; staff in another team 404 on a team event
- [x] Logs scanned after the run: no password, token, full card, ticket code or webhook secret

- **Addendum A:** add the team access, tree constraint and concurrent-move checks to the must-pass list.
---

## Addendum A: Teams

Source: Addendum A text (Dec 5, 2026), received in the session; the committed SPEC.md has only a separator where it was meant to go. Scope: built phases (0 to 4) plus the teams core. Unbuilt phases carry an "Addendum A" note under their GOTCHAS.

| ID | Requirement | Status |
|---|---|---|
| AD1 | `teams` (id, org_id, name, parent_team_id, created_at) and `team_memberships` (team_id, user_id, role lead or member, PK(team_id, user_id)); `events.team_id`. Forward-only migration. | Done |
| AD2 | `POST/GET/PATCH/DELETE /api/orgs/{orgId}/teams` with the "Managing teams" permissions: root teams owner-only, child teams by owner or a lead of the parent or any ancestor; PATCH and DELETE owner-only; GET any member. | Done |
| AD3 | `GET/POST/DELETE .../teams/{teamId}/members` (`user_id`, `role` lead or member; `201 {team_id, user, role}`). Target must be an org member (404). Leads manage their subtree but can only add users already in a team of that subtree; a user's first team and last team are owner-only (403 for leads, including self-removal). 409 already_member; removing a non-member 404. | Done |
| AD4 | Tree constraints: team_cycle (400, checked first), team_too_deep (400, max 5 levels including the moved subtree), team_not_empty (409: child teams or events in any status). | Done |
| AD5 | Lock the org row FOR UPDATE on every team create, move, delete and team-membership change. | Done |
| AD6 | `events.team_id` on create and PATCH, on every event object. Other-org team 404. Staff in teams may only set a team they cover (else 403). Changing team_id: owner, or lead of the current AND the new team; leads cannot move to null; anyone else who can see the event 403. | Done |
| AD7 | Removing a user from the org removes all their team memberships. | Done |
| AD8 | `src/services/access.ts`: isOwner, coveredTeamIds (teams the user belongs to plus descendants, recursive CTE), canSeeEvent, leadsEvent, and a SQL fragment for event lists. Owner: everything. Staff in no team: everything. Staff in teams: team_id IS NULL OR team_id in the covered set. leadsEvent is false for team_id NULL. | Done |
| AD9 | Every route that takes an event or something inside it returns 404 when the caller can't see the event (orders, pay and cancel by staff, tickets, check-in, attendees, CSV, covers). Buyers and public routes unaffected. | Done for built routes (events, ticket types, orders, pay, cancel, refunds, event cancel, check-in, attendees, CSV export, CSV import, cover upload; public cover GET unaffected) |
| AD10 | Lists filtered by the same rule: org events, org orders, attendees, CSV export, ledger. | Done (org events, org orders, ledger, attendees, CSV export) |
| AD11 | Leads may refund and view the ledger (entries and summary limited to events they lead) for events they lead; staff who don't lead the event still get 403. | Done (refunds, ledger and summary scoped to led events; event cancel stays owner-only) |
| AD12 | Webhooks: created_by and scope (owner or lead) fixed at creation; owner webhooks get everything; lead webhooks only get events the creator leads at fire time; leads list, delete and see deliveries only for their own webhooks (others 404). | Done |

**GOTCHAS**
- **Precedence on team member add:** caller org member (404), team in org (404), target org member (404), then permission (403), then body (400), then already_member (409).
- **Concurrency:** team create, move, delete and membership changes lock the org row FOR UPDATE; event create and PATCH take it FOR KEY SHARE, so a team cannot be deleted while an event is being attached to it.
- **One rule:** all event visibility goes through access.ts; no inline team checks in routes.

---

## Requirement → tests

Generated from the requirement tables above and the `it(...)` names in `tests/` (every test name starts with the IDs it covers). Run `npx vitest run -t "<ID>:"` to run one requirement's tests. 135 requirements; 127 have tests of their own; C1 and N1–N7 are verified by Docker runs, load runs and the ship check.

| ID | Status | Tests |
|---|---|---|
| C1 | Done | Verified on Docker, not in Vitest: `docker compose up --build` after every phase (health 200, migrations applied), `down -v`/`up` resets, and the `/hk-ship` fresh-clone check. |
| C2 | Done | `integration/phase0.test.ts`: C2: routes live under /api only (GET /health is 404) |
| C3 | Done | `integration/phase0.test.ts`: C3: GET /api/health returns 200 {status:"ok"}<br>`integration/phase0.test.ts`: C3: health is 503 in the error format when the DB is unreachable<br>`integration/phase0.test.ts`: C3: migrations are tracked and re-running applies nothing |
| C4 | Done | `unit/phase0-units.test.ts`: C4: defaults match compose (8080, 600 s hold, base 2 s, no allowed hosts)<br>`unit/phase0-units.test.ts`: C4: no hardcoded credentials: DATABASE_URL and CURSOR_SECRET are required<br>`unit/phase0-units.test.ts`: C4: WEBHOOK_ALLOWED_HOSTS is a trimmed, lowercased list<br>`unit/phase0-units.test.ts`: C4: bad numeric env fails fast<br>`unit/phase0-units.test.ts`: C4: compose lets the environment override tunables, with the same defaults |
| C5 | Done | `integration/phase0.test.ts`: C5: unknown route returns 404 not_found<br>`integration/phase0.test.ts`: C5: AppError maps to its exact status and code<br>`integration/phase0.test.ts`: C5: a crash returns 500 internal_error without leaking the message |
| C6 | Done | `integration/auth.test.ts`: C6: a NUL character in register or login input is a client error, never 500<br>`integration/auth.test.ts`: C6: a very long login email is a 401, never 500<br>`integration/phase0.test.ts`: C6: malformed JSON is 400 validation_error, not 500<br>`integration/phase0.test.ts`: C6/C10: malformed JSON is deferred until after guards (403 wins)<br>`integration/phase0.test.ts`: C6: empty body with JSON content type is treated as {}<br>`integration/phase0.test.ts`: C6: bodyless POST without content type is treated as {}<br>`integration/phase0.test.ts`: C6: unsupported content type is 400 validation_error, never 415<br>`integration/phase0.test.ts`: C6: non-object JSON body is 400<br>`integration/phase0.test.ts`: C6: JSON body over 1 MB is 413 payload_too_large<br>`integration/phase0.test.ts`: C6: unknown body fields are rejected with 400 validation_error (D33)<br>`integration/phase0.test.ts`: C6: only known fields (all optional at this layer) pass<br>`integration/phase0.test.ts`: C6: __proto__ keys are stripped |
| C7 | Done | `unit/phase0-units.test.ts`: C7: timestamps serialize with a trailing Z |
| C8 | Done | `integration/phase0.test.ts`: C8: malformed percent-encoding in the path is 404, not a crash<br>`integration/precedence.test.ts`: C8/C11: unknown or malformed org id -> 404<br>`integration/team-races.test.ts`: C8: NUL or malformed team and user ids are 404, never 500<br>`unit/phase0-units.test.ts`: C8: ids are opaque 22-char base64url and unique<br>`unit/phase0-units.test.ts`: C8: malformed ids are rejected |
| C9 | Done | `unit/phase0-units.test.ts`: C9: limit defaults to 50 and clamps above 100<br>`unit/phase0-units.test.ts`: C9: limit under 1 or non-integer is 400<br>`unit/phase0-units.test.ts`: C9: cursor round-trips within its scope<br>`unit/phase0-units.test.ts`: C9: forged, tampered or other-endpoint cursors are 400<br>`unit/phase0-units.test.ts`: C9: buildPage returns {items, next_cursor} and null at the end |
| C10 | Done | `integration/auth.test.ts`: C10: invalid body beats duplicate email (400 before 409)<br>`integration/phase0.test.ts`: C6/C10: malformed JSON is deferred until after guards (403 wins)<br>`integration/precedence.test.ts`: C10: valid bearer reaches the handler<br>`integration/precedence.test.ts`: C10: missing, malformed, unknown, expired or revoked bearer is 401 unauthenticated<br>`integration/precedence.test.ts`: C10: a bad token on a public route is ignored<br>`integration/precedence.test.ts`: C10: no auth + bad body -> 401<br>`integration/precedence.test.ts`: C10/C11: non-member + bad body -> 404<br>`integration/precedence.test.ts`: C10: staff on owner route + bad body -> 403<br>`integration/precedence.test.ts`: C10: owner + bad body -> 400; owner + unknown field -> 400<br>`integration/precedence.test.ts`: C10: owner + valid body + state conflict -> 409<br>`integration/precedence.test.ts`: C10: owner + valid body -> 200 |
| C11 | Done | `integration/precedence.test.ts`: C10/C11: non-member + bad body -> 404<br>`integration/precedence.test.ts`: C8/C11: unknown or malformed org id -> 404<br>`integration/precedence.test.ts`: C11: owner of org A using org B id -> 404, never 403 |
| C12 | Done | `integration/phase0.test.ts`: C12: authorization, password, card_number, secret and token are redacted |
| A1 | Done | `integration/auth.test.ts`: A1: returns 201 {user, token} and the token works<br>`integration/auth.test.ts`: A1: missing fields, wrong types, unknown fields and bad JSON are 400<br>`integration/auth.test.ts`: A1: invalid email formats are 400 |
| A2 | Done | `integration/auth.test.ts`: A2: 9 chars and 1,025 chars are 400; 10 and 1,024 are accepted<br>`integration/auth.test.ts`: A2: stored as a salted scrypt hash, never plaintext<br>`integration/auth.test.ts`: A2: long passwords are not truncated (differ only at char 75) |
| A3 | Done | `integration/auth.test.ts`: A3: duplicate email in any case is 409 email_taken<br>`integration/auth.test.ts`: A3: concurrent duplicate registrations create exactly one user |
| A4 | Done | `integration/auth.test.ts`: A4: returns 200 {user, token}, case-insensitive email, new token each time<br>`integration/auth.test.ts`: A4: wrong password and unknown email give the identical 401<br>`integration/auth.test.ts`: A4: empty, over-long or implausible credentials are the same 401, not 400<br>`integration/auth.test.ts`: A4: wrong types, missing fields and unknown fields are 400 |
| A5 | Done | `integration/auth.test.ts`: A5: attempts 1-11 wrong are 401, the 12th is 429 even with the right password<br>`integration/auth.test.ts`: A5: limit is per email; other emails are unaffected<br>`integration/auth.test.ts`: A5: successful logins do not count as failures<br>`integration/auth.test.ts`: A5: the limit lifts once the 60 s window passes<br>`integration/auth.test.ts`: A5: 20 concurrent correct logins all return 200 (successes never count)<br>`integration/auth.test.ts`: A5: implausible credentials count as failures toward the limit<br>`integration/auth.test.ts`: A5: 20 concurrent wrong logins -> exactly 11 x 401 and 9 x 429 |
| A6 | Done | `integration/auth.test.ts`: A6: token is 32 random bytes base64url, stored only as a SHA-256 hash<br>`integration/auth.test.ts`: A6: logout is 204 and revokes only that token<br>`integration/auth.test.ts`: A6: logout accepts an empty JSON body; without auth it is 401 even with a bad body<br>`integration/auth.test.ts`: A6: tokens past 24 h are rejected |
| A7 | Done | `integration/auth.test.ts`: A7: GET /api/me returns 200 {user} |
| A8 | Done | `integration/auth.test.ts`: A8: no response ever contains the password hash or token in user |
| A9 | Done | `integration/auth.test.ts`: A9: missing, malformed or unknown bearer on /me is 401 unauthenticated |
| M1 | Done | `integration/orgs.test.ts`: M1: returns 201 {org} and the creator becomes owner<br>`integration/orgs.test.ts`: M1: 401 without a token, even with a bad body<br>`integration/orgs.test.ts`: M1: missing or wrong-typed fields and unknown fields are 400 |
| M2 | Done | `integration/orgs.test.ts`: M2: slug must be lowercase letters, digits, hyphens, 3 to 40 chars<br>`integration/orgs.test.ts`: M2: name is 1 to 200 characters after trimming<br>`integration/orgs.test.ts`: M2: duplicate slug is 409 slug_taken, across users<br>`integration/orgs.test.ts`: M2: concurrent creates with one slug give exactly one 201 |
| M3 | Done | `integration/orgs.test.ts`: M3: lists only orgs the caller belongs to, oldest first, with role<br>`integration/orgs.test.ts`: M3: orgs come back oldest first by org creation, not by join time<br>`integration/orgs.test.ts`: M3: a cursor issued to another user is 400<br>`integration/orgs.test.ts`: M3: empty list for a user with no orgs<br>`integration/orgs.test.ts`: M3: paginates with limit and cursor<br>`integration/orgs.test.ts`: M3: bad limit or forged cursor is 400; 401 without a token |
| M4 | Done | `integration/orgs.test.ts`: M4: members (owner or staff) get 200 {org}<br>`integration/orgs.test.ts`: M4/M10: non-member, unknown and malformed ids are all 404 |
| M5 | Done | `integration/orgs.test.ts`: M5: members see {user, role} oldest first; no hashes or tokens<br>`integration/orgs.test.ts`: M5: paginates, and a cursor from another org is 400<br>`integration/orgs.test.ts`: M5/M10: non-member is 404 even with a bad limit |
| M6 | Done | `integration/orgs.test.ts`: M6: owner adds an existing user by email (case-insensitive) -> 201 {user, role}<br>`integration/orgs.test.ts`: M6/D38: a caller demoted before the insert cannot add members (re-checked under the org lock)<br>`integration/orgs.test.ts`: M6: unknown email is 404<br>`integration/orgs.test.ts`: M6: existing member is 409 already_member whatever the role<br>`integration/orgs.test.ts`: M6: concurrent adds of one user give one 201 and the rest 409<br>`integration/orgs.test.ts`: M6: bad role, bad email, missing or unknown fields are 400<br>`integration/orgs.test.ts`: M6/M10: staff get 403 and non-members 404, before body validation |
| M7 | Done | `integration/orgs.test.ts`: M7: owner changes a role -> 200 {user, role}<br>`integration/orgs.test.ts`: M7: target not a member (or unknown or malformed id) is 404<br>`integration/orgs.test.ts`: M7: bad role or unknown fields are 400<br>`integration/orgs.test.ts`: M7/M10: precedence is 404 (caller), 404 (target), 403, 400 |
| M8 | Done | `integration/orgs.test.ts`: M8: owner removes a member -> 204, and they lose access<br>`integration/orgs.test.ts`: M8/M10: staff get 403, non-members 404, unknown target 404<br>`integration/orgs.test.ts`: M8: a body with unknown fields is 400 |
| M9 | Done | `integration/orgs.test.ts`: M9: the only owner cannot demote or remove themselves<br>`integration/orgs.test.ts`: M9: an owner may step down while another owner remains (D12)<br>`integration/orgs.test.ts`: M9: two owners demoting each other at once -> one 200, one 409 last_owner<br>`integration/orgs.test.ts`: M9: two owners removing each other at once -> one 204, one 409 last_owner |
| M10 | Done | `integration/orgs.test.ts`: M4/M10: non-member, unknown and malformed ids are all 404<br>`integration/orgs.test.ts`: M5/M10: non-member is 404 even with a bad limit<br>`integration/orgs.test.ts`: M6/M10: staff get 403 and non-members 404, before body validation<br>`integration/orgs.test.ts`: M7/M10: precedence is 404 (caller), 404 (target), 403, 400<br>`integration/orgs.test.ts`: M8/M10: staff get 403, non-members 404, unknown target 404<br>`integration/orgs.test.ts`: M10: an owner of org A gets 404 on every route of org B |
| E1 | Done | `integration/events.test.ts`: E1: owner and staff get 201 {event} with status draft<br>`integration/events.test.ts`: E1: trims strings, allows an empty description and enforces lengths<br>`integration/events.test.ts`: E1: missing, wrong-typed, unknown fields and bad JSON are 400<br>`integration/events.test.ts`: E1: description is optional and defaults to empty (D40); wrong type is still 400<br>`integration/events.test.ts`: E1: a NUL character is 400, never 500<br>`integration/events.test.ts`: E1: 401 without a token, 404 for non-members and unknown orgs, before body checks |
| E2 | Done | `integration/events.test.ts`: E2: unknown or offset-style time zones are 400 validation_error<br>`integration/events.test.ts`: E2: time zone names are stored in canonical IANA casing |
| E3 | Done | `integration/events.test.ts`: E3: offsets, Z, spaces, impossible dates and 24:00 are 400 validation_error<br>`integration/events.test.ts`: E3: years past 9998 are 400, so UTC output always keeps the YYYY-MM-DDTHH:mm:ss.sssZ shape<br>`integration/events.test.ts`: E3: seconds are optional and local times are echoed exactly as sent |
| E4 | Done | `integration/events.test.ts`: E4: a skipped local time is 400 invalid_local_time (start or end)<br>`integration/events.test.ts`: E4/E5: half-hour and southern-hemisphere DST shifts |
| E5 | Done | `integration/events.test.ts`: E5: a repeated local time resolves to the earlier occurrence<br>`integration/events.test.ts`: E4/E5: half-hour and southern-hemisphere DST shifts |
| E6 | Done | `integration/events.test.ts`: E6: ends_at must be after starts_at |
| E7 | Done | `integration/events.test.ts`: E7: members list all statuses, oldest first, paginated with a scoped cursor<br>`integration/events.test.ts`: E7: get returns {event, ticket_types} for any status<br>`integration/events.test.ts`: E7: cross-org, unknown and malformed ids are 404; no token is 401 |
| E8 | Done | `integration/events.test.ts`: E8: changes only the fields sent; an empty body changes nothing<br>`integration/events.test.ts`: E8: changing the time zone recomputes UTC from the stored local times<br>`integration/events.test.ts`: E8: merged values are re-validated (end order, DST gap)<br>`integration/events.test.ts`: E8: bad or unknown fields are 400; published events stay editable (D16)<br>`integration/events.test.ts`: E8: 401, then 404 for another org, before body checks |
| E9 | Done | `integration/events.test.ts`: E9: needs a ticket type, then publishes; repeating it is a 200 no-op<br>`integration/events.test.ts`: E9: 401, 404, then 400 for unknown body fields<br>`integration/events.test.ts`: E9: concurrent publishes all return 200 published |
| E10 | Done | `integration/events.test.ts`: E10: edit, publish, ticket type add and edit are 409 event_cancelled<br>`integration/events.test.ts`: E10: a bad body on a cancelled event is 400, not 409 |
| E11 | Done | `integration/events.test.ts`: E11: lists only published events, without auth<br>`integration/events.test.ts`: E11: ?org={slug} filters; unknown or odd slugs give an empty list<br>`integration/events.test.ts`: E11: paginates oldest first; bad limit, forged or other-filter cursor is 400 |
| E12 | Done | `integration/events.test.ts`: E12: published events return {event, ticket_types}; everything else is 404 |
| T1 | Done | `integration/ticket-types.test.ts`: T1: owner and staff get 201 {ticket_type}; max_per_order defaults to 10<br>`integration/ticket-types.test.ts`: T1: name is 1 to 200 characters; unknown or missing fields are 400<br>`integration/ticket-types.test.ts`: T1: 401, 404 (non-member, unknown event, event of another org), before body checks |
| T2 | Done | `integration/ticket-types.test.ts`: T2: accepts the bounds<br>`integration/ticket-types.test.ts`: T2: out of range, floats, strings and null are 400 |
| T3 | Done | `integration/ticket-types.test.ts`: T3: accepts UTC timestamps, either or both, and returns them in ISO Z form<br>`integration/ticket-types.test.ts`: T3: non-UTC, malformed or impossible timestamps are 400<br>`integration/ticket-types.test.ts`: T3: sales_start >= sales_end is 400, also after merging a PATCH |
| T4 | Done | `integration/ticket-types.test.ts`: T4: subtracts valid and checked-in tickets and live holds only<br>`integration/ticket-types.test.ts`: T4: never negative |
| T5 | Done | `integration/orders.test.ts`: T5: lowering quantity while orders arrive never leaves consumed above quantity<br>`integration/ticket-types.test.ts`: T5: changes only the fields sent and can clear sales times with null<br>`integration/ticket-types.test.ts`: T5: lowering quantity below sold plus held is 409 quantity_below_sold<br>`integration/ticket-types.test.ts`: T5: concurrent quantity patches leave one consistent value, never below consumed<br>`integration/ticket-types.test.ts`: T5: overdue holds do not block lowering the quantity<br>`integration/ticket-types.test.ts`: T5: bad fields are 400; wrong event, org or id is 404 |
| T6 | Done | `integration/events.test.ts`: T6: there is no event delete route |
| O1 | Done | `integration/orders.test.ts`: O1/O8: 201 {order, tickets}; paid-for orders are pending, hold stock and expire after ORDER_HOLD_SECONDS |
| O2 | Done | `integration/orders.test.ts`: O2: draft, cancelled, unknown and malformed events are 404; no token is 401 first |
| O3 | Done | `integration/orders.test.ts`: O3: malformed items are 400 validation_error and hold nothing |
| O4 | Done | `integration/orders.test.ts`: O4: lines for one ticket type are merged before the max_per_order check<br>`integration/orders.test.ts`: O4: max_per_order_exceeded (400) wins over sold_out (409) |
| O5 | Done | `integration/orders.test.ts`: O5: before sales_start or after sales_end is 409 sales_closed<br>`integration/orders.test.ts`: O5: after the event has started, sales are closed even without sales_end<br>`integration/orders.test.ts`: O5: sales_closed is checked before sold_out, and one closed line fails the whole order |
| O6 | Done | `integration/orders.test.ts`: O6: all or nothing: one short line fails with 409 sold_out and holds nothing<br>`integration/orders.test.ts`: O6: live holds count against stock; overdue holds do not<br>`integration/orders.test.ts`: O6: a hold that expires while the order waits for the lock no longer counts |
| O7 | Done | `integration/orders.test.ts`: O7: 60 concurrent buyers for 10 tickets: exactly 10 succeed, never oversold<br>`integration/orders.test.ts`: O7: concurrent mixed-size orders across two ticket types never oversell either<br>`integration/payments.test.ts`: X1/O7: a pay that waits past expires_at is 409 and a new buyer gets the stock; never oversold |
| O8 | Done | `integration/orders.test.ts`: O1/O8: 201 {order, tickets}; paid-for orders are pending, hold stock and expire after ORDER_HOLD_SECONDS<br>`integration/orders.test.ts`: O8: expires_at counts from when the order is placed, not from when the request started waiting |
| O9 | Done (order.paid webhook lands with W1-W6) | `integration/orders.test.ts`: O9: total 0 is paid at once with one ticket per unit and no ledger entry |
| I1 | Done | `integration/orders.test.ts`: I1: Idempotency-Key is required, 1 to 255 printable ASCII characters |
| I2 | Done | `integration/orders.test.ts`: I2: same key and same body (any line order or split) replays the original 201 and creates nothing<br>`integration/orders.test.ts`: I2: a replay returns the original body even after the order changed<br>`integration/orders.test.ts`: I2: a replay still returns the original 201 after the event is cancelled; a new body gets 404<br>`integration/orders.test.ts`: I2: replaying a free order returns the same tickets and issues no more |
| I3 | Done | `integration/orders.test.ts`: I3: same key with a different body is 409 idempotency_conflict; keys are per user<br>`integration/orders.test.ts`: I3: a reused key with a different body that fails a 400 check gets the 400, not 409<br>`integration/orders.test.ts`: I3: concurrent requests with one key and different bodies create one order; losers get 409 |
| I4 | Done | `integration/orders.test.ts`: I4: failed requests (sold_out, max_per_order, validation) do not use up the key |
| I5 | Done | `integration/orders.test.ts`: I5: 15 concurrent requests with one key create exactly one order and all get the same 201<br>`integration/orders.test.ts`: I5: concurrent same key on a free order issues tickets once |
| P1 | Done | `integration/payments.test.ts`: P1/P3/P5: the success card pays: 200 {order, tickets}, one ticket per unit, one ledger entry<br>`integration/payments.test.ts`: P1: the decline card is 402 payment_declined and the order stays pending<br>`integration/payments.test.ts`: P1: any other card value is 400 invalid_card; a missing or unknown field is 400 validation_error |
| P2 | Done | `integration/payments.test.ts`: P2: paying a paid, cancelled or free order is 409 invalid_order_state<br>`integration/payments.test.ts`: P2: a decline racing a success on one order: one 200, tickets once, order paid<br>`integration/payments.test.ts`: P2: card format (400) is checked before order state (409)<br>`integration/payments.test.ts`: P2: 10 concurrent pays charge once: one 200, nine 409, tickets and ledger written once<br>`integration/payments.test.ts`: P2/X1: pay racing the sweeper at the deadline: the order ends paid with tickets or expired without<br>`integration/payments.test.ts`: P2: a pending order on an event cancelled meanwhile cannot be paid |
| P3 | Done (order.paid webhook lands with W1-W6) | `integration/payments.test.ts`: P1/P3/P5: the success card pays: 200 {order, tickets}, one ticket per unit, one ledger entry |
| P4 | Done | `integration/payments.test.ts`: P4: the full card number is never stored or logged |
| P5 | Done | `integration/payments.test.ts`: P1/P3/P5: the success card pays: 200 {order, tickets}, one ticket per unit, one ledger entry |
| X1 | Done (waitlist promotion lands with Phase 6) | `integration/payments.test.ts`: X1: past expires_at, pay and cancel are 409 even before the sweeper; the order shows expired<br>`integration/payments.test.ts`: X1: the sweeper marks overdue pending orders expired and leaves the rest alone<br>`integration/payments.test.ts`: X1: an expired order frees its stock for new buyers<br>`integration/payments.test.ts`: X1/O7: a pay that waits past expires_at is 409 and a new buyer gets the stock; never oversold<br>`integration/payments.test.ts`: P2/X1: pay racing the sweeper at the deadline: the order ends paid with tickets or expired without |
| X2 | Done | `integration/payments.test.ts`: X2: a cancel that waits past expires_at is 409 invalid_order_state and the order is expired<br>`integration/payments.test.ts`: X2: the buyer cancels a pending order: 200 {order}, stock released at once<br>`integration/payments.test.ts`: X2: a paid order cannot be cancelled; unknown body fields are 400<br>`integration/payments.test.ts`: X2: pay and cancel racing: exactly one wins |
| V1 | Done | `integration/payments.test.ts`: V1: buyer, owner and staff see {order, tickets}; anyone else gets 404 |
| V2 | Done | `integration/payments.test.ts`: V2: org members who are not the buyer get 403 on pay and cancel; others get 404 (before 400)<br>`integration/payments.test.ts`: V2: an org member who bought their own ticket can pay it |
| V3 | Done | `integration/payments.test.ts`: V3: /me/orders lists only my orders, oldest first, paginated, with items<br>`integration/payments.test.ts`: V3: expired orders show as expired in lists<br>`integration/payments.test.ts`: V3: /me/tickets lists tickets whose holder_email matches mine, case-insensitively<br>`integration/payments.test.ts`: V3: /orgs/{orgId}/orders lists the org's orders for owner and staff; others 404 |
| R1 | Done | `integration/refunds.test.ts`: R1/R3/R4/R7: owner refunds one ticket: 201 {refund, order}, partially_refunded, one refund ledger entry, inventory back<br>`integration/refunds.test.ts`: R1: staff 403, other org 404, unknown order 404, outsider 404, no token 401<br>`integration/refunds.test.ts`: R1/R5: precedence: staff with a bad body get 403; 400 for bad bodies and missing key<br>`integration/refunds.test.ts`: R1: an owner demoted while their refund waits gets 403 and nothing is refunded |
| R2 | Done | `integration/refunds.test.ts`: R2: pending, cancelled and refunded orders are 409 invalid_order_state |
| R3 | Done | `integration/refunds.test.ts`: R1/R3/R4/R7: owner refunds one ticket: 201 {refund, order}, partially_refunded, one refund ledger entry, inventory back<br>`integration/refunds.test.ts`: R3/R7: a free order refund voids tickets, marks refunded, writes no ledger entry |
| R4 | Done | `integration/refunds.test.ts`: R1/R3/R4/R7: owner refunds one ticket: 201 {refund, order}, partially_refunded, one refund ledger entry, inventory back<br>`integration/refunds.test.ts`: R4: refunding the rest makes the order refunded; amount is the sum of ticket prices |
| R5 | Done | `integration/refunds.test.ts`: R1/R5: precedence: staff with a bad body get 403; 400 for bad bodies and missing key<br>`integration/refunds.test.ts`: R5: a ticket from another order (or unknown) is 400 and nothing is refunded<br>`integration/refunds.test.ts`: R5: already void is 409 already_refunded; checked in is 409 ticket_checked_in; nothing refunded; 400 beats 409 |
| R6 | Done | `integration/refunds.test.ts`: R6: same key and same ticket set (any order) replays the 201; different body 409 idempotency_conflict<br>`integration/refunds.test.ts`: R6: concurrent requests with the same key refund once; different keys for one ticket: one 201, one 409<br>`integration/refunds.test.ts`: R6: a finished refund replays its 201 even after the event was cancelled |
| R7 | Done | `integration/refunds.test.ts`: R1/R3/R4/R7: owner refunds one ticket: 201 {refund, order}, partially_refunded, one refund ledger entry, inventory back<br>`integration/refunds.test.ts`: R3/R7: a free order refund voids tickets, marks refunded, writes no ledger entry |
| L1 | Done | `integration/refunds.test.ts`: L1: owner sees entries oldest first with the org-wide summary on every page; staff 403; outsider 404 |
| L2 | Done (DB trigger) | `integration/refunds.test.ts`: L2: the database refuses to update or delete a ledger entry |
| L3 | Done | `integration/refunds.test.ts`: L3: after concurrent buying, paying and refunding, gross and refunded match orders and void tickets |
| X3 | Done | `integration/refunds.test.ts`: X3: voids every ticket (checked-in and comp too), refunds paid orders, cancels pending ones, clears the waitlist<br>`integration/refunds.test.ts`: X3: staff 403, outsider 404, already cancelled 409 event_cancelled, drafts and started events can be cancelled<br>`integration/refunds.test.ts`: X3: cancellation racing orders, payments and refunds leaves no live ticket and a balanced ledger<br>`integration/refunds.test.ts`: X3: an owner demoted while their cancel waits gets 403 and the event is not cancelled |
| W1 | Done | `integration/waitlist.test.ts`: W1/W2: joining a sold-out type is 201 {position}, positions are 1-based and first come first served<br>`integration/waitlist.test.ts`: W1: not sold out 409 not_sold_out; twice 409 already_on_waitlist; no token 401<br>`integration/waitlist.test.ts`: W1: draft, cancelled or unknown event and a ticket type of another event are 404; started event 409 sales_closed<br>`integration/waitlist.test.ts`: W1: rejoining while a released unit awaits promotion is 409 already_on_waitlist |
| W2 | Done | `integration/waitlist.test.ts`: W1/W2: joining a sold-out type is 201 {position}, positions are 1-based and first come first served<br>`integration/waitlist.test.ts`: W2/W3: leaving moves everyone behind up; leave and me are 404 when not on the list<br>`integration/waitlist.test.ts`: W2: concurrent joins get distinct positions 1..n |
| W3 | Done | `integration/waitlist.test.ts`: W2/W3: leaving moves everyone behind up; leave and me are 404 when not on the list |
| W4 | Done | `integration/waitlist.test.ts`: W4: cancelling an order promotes the first person: a pending order for 1 ticket held ORDER_HOLD_SECONDS; they leave the list<br>`integration/waitlist.test.ts`: W4: a refund promotes the next person in the same request<br>`integration/waitlist.test.ts`: W4: a free ticket type promotes straight to a paid order with its ticket and no ledger entry<br>`integration/waitlist.test.ts`: W4/W5: expiry promotes (sweeper), and a promoted order that expires or is cancelled promotes the next<br>`integration/waitlist.test.ts`: W4: concurrent cancels and refunds never promote more people than units released, nor anyone twice<br>`integration/waitlist.test.ts`: W4: event cancellation clears the list with no promotions<br>`integration/waitlist.test.ts`: W4: reads promote without waiting for the sweeper: waitlist/me and /me/orders<br>`integration/waitlist.test.ts`: W4: a bulk release promotes everyone in line order, using the (ticket_type_id, seq) index<br>`integration/waitlist.test.ts`: W4: a bulk release of a free ticket type issues one paid order and one ticket per person |
| W5 | Done | `integration/waitlist.test.ts`: W4/W5: expiry promotes (sweeper), and a promoted order that expires or is cancelled promotes the next |
| W6 | Done | `integration/waitlist.test.ts`: W6: an expired hold is never sold publicly while people wait: the order request promotes first, then is sold_out<br>`integration/waitlist.test.ts`: W6: each released unit promotes one person; leftovers go back on public sale only once the list is empty<br>`integration/waitlist.test.ts`: W6: no promotion once the event has started; the person stays on the list<br>`integration/waitlist.test.ts`: W6: remaining never advertises units that people are waiting for |
| K1 | Done | `integration/checkin.test.ts`: K1: owner and staff check in a valid ticket: 200 {ticket} checked_in with checked_in_at<br>`integration/checkin.test.ts`: K1: precedence: 401, outsider 404, other org event 404, bad bodies 400<br>`integration/checkin.test.ts`: K1-K3: check-in racing a refund of the same ticket: exactly one wins; a cancelled event's tickets are ticket_void |
| K2 | Done | `integration/checkin.test.ts`: K2: a second check-in is 409 already_checked_in; two at once give exactly one 200<br>`integration/checkin.test.ts`: K1-K3: check-in racing a refund of the same ticket: exactly one wins; a cancelled event's tickets are ticket_void |
| K3 | Done | `integration/checkin.test.ts`: K3: void ticket 409 ticket_void; unknown code, malformed code or another event's ticket 404<br>`integration/checkin.test.ts`: K1-K3: check-in racing a refund of the same ticket: exactly one wins; a cancelled event's tickets are ticket_void |
| AT1 | Done | `integration/checkin.test.ts`: AT1: owner and staff get a paginated list of every ticket with holder and status, without codes<br>`integration/checkin.test.ts`: AT1/AT2: q with a cursor walks pages without gaps; foreign cursor, repeated params 400; empty list; limit clamps to 100 |
| AT2 | Done | `integration/checkin.test.ts`: AT2: ?q= is a case-insensitive substring of name or email; % and _ are literal<br>`integration/checkin.test.ts`: AT1/AT2: q with a cursor walks pages without gaps; foreign cursor, repeated params 400; empty list; limit clamps to 100 |
| CX1 | Done | `integration/checkin.test.ts`: CX1: 200 text/csv with the exact header and every ticket in every status<br>`integration/checkin.test.ts`: CX1: raw bytes: exact header line, CRLF endings, no BOM, attachment disposition<br>`integration/checkin.test.ts`: CX1: a large export holds every ticket exactly once, oldest first |
| CX2 | Done | `integration/checkin.test.ts`: CX2: formula-like and awkward names are neutralised and quoted so Excel and Sheets read them as text<br>`integration/checkin.test.ts`: CX2: a formula after a ; or tab inside a cell is neutralised too (Excel in ;-separator locales) |
| H1 | Done | `integration/webhooks.test.ts`: H1: owner creates (201 {webhook, secret}), lists without secrets, deletes (204)<br>`integration/webhooks.test.ts`: H1/H2/H9: staff 403, outsider 404, no token 401; bad bodies 400 |
| H2 | Done | `integration/webhooks.test.ts`: H1/H2/H9: staff 403, outsider 404, no token 401; bad bodies 400<br>`integration/webhooks.test.ts`: H2/H3: each trigger fires its type only to subscribers: refunded, checked_in, waitlist.promoted (+order.paid if free), event.cancelled<br>`integration/webhooks.test.ts`: H2: a webhook only receives subscribed types |
| H3 | Done | `integration/webhooks.test.ts`: H3/H4/H5: paying writes an outbox row (no delivery in the request); the worker POSTs a signed body without codes<br>`integration/webhooks.test.ts`: H2/H3: each trigger fires its type only to subscribers: refunded, checked_in, waitlist.promoted (+order.paid if free), event.cancelled |
| H4 | Done | `integration/webhooks.test.ts`: H3/H4/H5: paying writes an outbox row (no delivery in the request); the worker POSTs a signed body without codes |
| H5 | Done | `integration/webhooks.test.ts`: H3/H4/H5: paying writes an outbox row (no delivery in the request); the worker POSTs a signed body without codes<br>`integration/webhooks.test.ts`: H5: deleting a webhook while an order is being paid never fails the payment<br>`integration/webhooks.test.ts`: H5/H7: one org with slow receivers cannot hold up delivery for other orgs |
| H6 | Done | `integration/webhooks.test.ts`: H6/H8: non-2xx fails and retries with BASE * 2^(attempt-1); 5 attempts at most, same id each time<br>`integration/webhooks.test.ts`: H6: a redirect is a failure and is not followed; a timeout and a refused connection record status_code null<br>`integration/webhooks.test.ts`: H6: once the status arrives the connection is closed; a trickled body cannot hold the socket<br>`unit/phase0-units.test.ts`: H6: WEBHOOK_RETRY_BASE_SECONDS accepts 0 and fractions; rejects negatives and junk |
| H7 | Done | `integration/webhooks.test.ts`: H7: concurrent workers deliver each event exactly once; an idempotent replay adds no event<br>`integration/webhooks.test.ts`: H7: an event claimed by a worker that died is re-sent with the same id once its lease expires<br>`integration/webhooks.test.ts`: H5/H7: one org with slow receivers cannot hold up delivery for other orgs |
| H8 | Done | `integration/webhooks.test.ts`: H6/H8: non-2xx fails and retries with BASE * 2^(attempt-1); 5 attempts at most, same id each time |
| H9 | Done | `integration/webhooks.test.ts`: H1/H2/H9: staff 403, outsider 404, no token 401; bad bodies 400<br>`integration/webhooks.test.ts`: H9: delivery re-checks the address: a webhook pointing at a private IP is never contacted<br>`unit/ssrf.test.ts`: H9: rejects loopback, private, link-local, metadata, CGNAT, unspecified, multicast and mapped forms<br>`unit/ssrf.test.ts`: H9: only http and https, and a parseable URL<br>`unit/ssrf.test.ts`: H9: public hosts pass and pin the checked address<br>`unit/ssrf.test.ts`: H9: a DNS answer that never comes is a 400 within the deadline, not a hang<br>`unit/ssrf.test.ts`: H9: WEBHOOK_ALLOWED_HOSTS is an exact, case-insensitive hostname match and skips the check |
| CV1 | Done | `integration/covers.test.ts`: CV1/CV4: owner uploads a PNG; 200 {cover_url}; event shows cover_url; GET serves the bytes<br>`integration/covers.test.ts`: CV1: staff can upload; a new upload replaces the old one (JPEG now)<br>`integration/covers.test.ts`: CV1: 401 without a token, 404 for outsiders, unknown events and hidden team events (AD9)<br>`integration/covers.test.ts`: CV1: 400 validation_error when the file field is missing or the body is not multipart<br>`integration/covers.test.ts`: CV1: a cancelled event is 409 event_cancelled; a bad file is still 400 first<br>`integration/covers.test.ts`: CV1: staff may upload a cover to a draft; it is served once published<br>`integration/covers.test.ts`: CV1: a file part with no filename and an image type is still the file<br>`integration/covers.test.ts`: CV1: cover_url appears on org list, public list, PATCH and publish responses<br>`integration/covers.test.ts`: CV1: concurrent uploads leave exactly one cover, equal to one of them |
| CV2 | Done | `integration/covers.test.ts`: CV2: anything but PNG or JPEG magic bytes is 400 unsupported_media_type, whatever the name or type says<br>`integration/covers.test.ts`: CV2: a PNG named .txt with a text type is still a PNG |
| CV3 | Done | `integration/covers.test.ts`: CV3: exactly 5,242,880 bytes is accepted; one more is 413 payload_too_large |
| CV4 | Done | `integration/covers.test.ts`: CV1/CV4: owner uploads a PNG; 200 {cover_url}; event shows cover_url; GET serves the bytes<br>`integration/covers.test.ts`: CV4: 404 JSON with no cover, for drafts, cancelled events, unknown or bad ids<br>`integration/covers.test.ts`: CV4: ETag on GET; If-None-Match answers 304 with no body; a new upload changes the ETag<br>`integration/covers.test.ts`: CV4: repeat GETs of an unchanged cover are served from memory, not re-read from the database<br>`integration/covers.test.ts`: CV4: HEAD, Content-Length and CSP |
| CI1 | Done | `integration/import.test.ts`: CI1/CI3: owner and staff import; 200 {imported, errors}; comp tickets with price 0, no order, no ledger<br>`integration/import.test.ts`: CI1: 401 without a token, 404 for outsiders, unknown events and bad ids<br>`integration/import.test.ts`: CI1: 400 when the file field is missing, the body is not multipart, or headers are missing or repeated<br>`integration/import.test.ts`: CI1: a cancelled event is 409 event_cancelled; a bad file still 400 first |
| CI2 | Done | `integration/import.test.ts`: CI2: strips a UTF-8 BOM; header names are case- and space-insensitive in any order; quoted fields and CRLF<br>`integration/import.test.ts`: CI2: names are stored verbatim (formula text is only neutralised on export)<br>`integration/import.test.ts`: CI2: a file that is not UTF-8 is 400 |
| CI3 | Done | `integration/import.test.ts`: CI1/CI3: owner and staff import; 200 {imported, errors}; comp tickets with price 0, no order, no ledger |
| CI4 | Done | `integration/import.test.ts`: CI4: invalid rows are skipped and reported by data row number; valid rows are imported; blank lines ignored<br>`integration/import.test.ts`: CI4: a row with broken quoting is a row error, not a file error; other rows still import<br>`integration/import.test.ts`: CI4: a header with no data rows imports nothing |
| CI5 | Done | `integration/import.test.ts`: CI5: valid rows needing more than remaining for any type reject the whole import with 409 sold_out<br>`integration/import.test.ts`: CI5: people still on the waitlist count against remaining, as in the public remaining<br>`integration/import.test.ts`: CI5: live pending holds count against remaining<br>`integration/import.test.ts`: CI5: concurrent imports never oversell |
| CI6 | Done | `integration/import.test.ts`: CI6: a file over 1,048,576 bytes is 413 payload_too_large<br>`integration/import.test.ts`: CI6: 1,000 data rows are accepted; 1,001 are 413 |
| N1 | Done (p99 <= 44 ms reads, p95 189 ms order create; see ARCHITECTURE) | Ship check: evidence in ARCHITECTURE "Concurrency and performance" (N1, N2; LOAD-1 in `integration/load.test.ts`), SEC-1–SEC-4 in `integration/security.test.ts` and `unit/ssrf-sec.test.ts` (N3), the docs themselves (N4–N6), `/hk-ship` (N7). |
| N2 | Done (LOAD-1 cascade index added) | Ship check: evidence in ARCHITECTURE "Concurrency and performance" (N1, N2; LOAD-1 in `integration/load.test.ts`), SEC-1–SEC-4 in `integration/security.test.ts` and `unit/ssrf-sec.test.ts` (N3), the docs themselves (N4–N6), `/hk-ship` (N7). |
| N3 | Done (/hk-security; npm audit 0 vulnerabilities) | Ship check: evidence in ARCHITECTURE "Concurrency and performance" (N1, N2; LOAD-1 in `integration/load.test.ts`), SEC-1–SEC-4 in `integration/security.test.ts` and `unit/ssrf-sec.test.ts` (N3), the docs themselves (N4–N6), `/hk-ship` (N7). |
| N4 | Done (README.md: summary, quick start, API table, tests, structure, limits) | Ship check: evidence in ARCHITECTURE "Concurrency and performance" (N1, N2; LOAD-1 in `integration/load.test.ts`), SEC-1–SEC-4 in `integration/security.test.ts` and `unit/ssrf-sec.test.ts` (N3), the docs themselves (N4–N6), `/hk-ship` (N7). |
| N5 | Done (root HARNESS.md; harness files in .claude/, CLAUDE.md, scripts/) | Ship check: evidence in ARCHITECTURE "Concurrency and performance" (N1, N2; LOAD-1 in `integration/load.test.ts`), SEC-1–SEC-4 in `integration/security.test.ts` and `unit/ssrf-sec.test.ts` (N3), the docs themselves (N4–N6), `/hk-ship` (N7). |
| N6 | Done (D1-D94) | Ship check: evidence in ARCHITECTURE "Concurrency and performance" (N1, N2; LOAD-1 in `integration/load.test.ts`), SEC-1–SEC-4 in `integration/security.test.ts` and `unit/ssrf-sec.test.ts` (N3), the docs themselves (N4–N6), `/hk-ship` (N7). |
| N7 | Todo | Ship check: evidence in ARCHITECTURE "Concurrency and performance" (N1, N2; LOAD-1 in `integration/load.test.ts`), SEC-1–SEC-4 in `integration/security.test.ts` and `unit/ssrf-sec.test.ts` (N3), the docs themselves (N4–N6), `/hk-ship` (N7). |
| AD1 | Done | `unit/access.test.ts`: AD1: the teams and team_memberships tables exist with the role check |
| AD2 | Done | `integration/team-races.test.ts`: AD2: an owner demoted while their root-team create waits gets 403<br>`integration/team-races.test.ts`: AD2: an owner demoted while a team delete waits gets 403<br>`integration/teams.test.ts`: AD2: the owner creates a root team: 201 {team}<br>`integration/teams.test.ts`: AD2: only owners create root teams; a lead creates children anywhere in their subtree<br>`integration/teams.test.ts`: AD2: other-org parent or org is 404; non-members 404; 401 first<br>`integration/teams.test.ts`: AD2: bad names, wrong types and unknown fields are 400; staff with no rights get 403 first<br>`integration/teams.test.ts`: AD2: any member lists every team of the org, oldest first, paginated<br>`integration/teams.test.ts`: AD2: owner renames and moves; leads and staff get 403 |
| AD3 | Done | `integration/team-races.test.ts`: AD3: an owner demoted while removing staff from their last team gets 403; staff keep the team<br>`integration/teams.test.ts`: AD3: the owner adds an org member: 201 {team_id, user, role}; the list shows {user, role}<br>`integration/teams.test.ts`: AD3: a target who is not an org member is 404, even for callers without rights (404 before 403)<br>`integration/teams.test.ts`: AD3: already in the team is 409 already_member whatever the role; bad role 400<br>`integration/teams.test.ts`: AD3: a lead adds users already in their subtree, but never to a first team (403)<br>`integration/teams.test.ts`: AD3: a lead cannot remove anyone (themselves included) from their last team; the owner can<br>`integration/teams.test.ts`: AD3: removing someone not in the team is 404; staff without rights 403; other org 404 |
| AD4 | Done | `integration/team-races.test.ts`: AD4/AD5: deleting a team while events are attached to it: never both succeed, never 500<br>`integration/teams.test.ts`: AD4: a parent that is the team itself or a descendant is 400 team_cycle<br>`integration/teams.test.ts`: AD4: depth 6 is team_too_deep, on create and when moving a subtree<br>`integration/teams.test.ts`: AD4: team_cycle is checked before team_too_deep<br>`integration/teams.test.ts`: AD4: deleting a team with children or events (any status) is 409 team_not_empty |
| AD5 | Done | `integration/team-races.test.ts`: AD5: orders, event moves, team creates and ticket-type edits at once never deadlock (no 500)<br>`integration/team-races.test.ts`: AD5: an event PATCH waiting on an order's event lock never deadlocks with a team create<br>`integration/team-races.test.ts`: AD4/AD5: deleting a team while events are attached to it: never both succeed, never 500<br>`integration/teams.test.ts`: AD5: two concurrent team moves cannot create a cycle |
| AD6 | Done | `integration/team-access.test.ts`: AD6: every event object carries team_id, including public routes<br>`integration/team-access.test.ts`: AD6: team_id of another org (or unknown) is 404; wrong type 400<br>`integration/team-access.test.ts`: AD6: on create, staff in teams may set no team or a team they cover, else 403; staff in no team may set any<br>`integration/team-access.test.ts`: AD6: moving an event: owner always; a lead of the current and the new team; leads never to null<br>`integration/team-access.test.ts`: AD6: a member who covers the event but does not lead it gets 403 when moving it |
| AD7 | Done | `integration/teams.test.ts`: AD7: removing a user from the org removes all their team memberships |
| AD8 | Done | `unit/access.test.ts`: AD8: coveredTeamIds is the user's teams plus all descendants, never ancestors or siblings<br>`unit/access.test.ts`: AD8: owner sees everything; staff in no team sees everything; staff in teams sees only covered or no-team events<br>`unit/access.test.ts`: AD8: covers vs leads on a no-team event: covered by all, led by nobody<br>`unit/access.test.ts`: AD8: a member (not lead) covers but does not lead |
| AD9 | Done for built routes (events, ticket types, orders, pay, cancel, refunds, event cancel, check-in, attendees, CSV export, CSV import, cover upload; public cover GET unaffected) | `integration/checkin.test.ts`: AD9: staff in another team get 404 on check-in, attendees and CSV for a hidden event<br>`integration/checkin.test.ts`: AD9: the owner (even in a team) and staff in no team see a team event's attendees and CSV<br>`integration/import.test.ts`: AD9: staff in another team get 404 for a hidden event<br>`integration/team-access.test.ts`: AD9: a Toronto > Music member cannot see Toronto or Toronto > Sports events (404 everywhere)<br>`integration/team-access.test.ts`: AD9: ticket-type edits inside a hidden event are 404<br>`integration/team-access.test.ts`: AD9: an owner in a team still sees everything; staff in no team see everything<br>`integration/team-access.test.ts`: AD9: a lead covers their whole subtree, never above it<br>`integration/team-access.test.ts`: AD9: staff removed from their last team by the owner see everything again<br>`integration/team-access.test.ts`: AD9: public routes are not affected by teams<br>`integration/team-access.test.ts`: AD9: staff see orders only for events they can see; pay and cancel are 403 if visible, 404 if not<br>`integration/team-access.test.ts`: AD9: buyers keep access to their own orders and tickets whatever their teams<br>`integration/team-access.test.ts`: AD9: a cancelled event in a hidden team is still 404 |
| AD10 | Done (org events, org orders, ledger, attendees, CSV export) | `integration/team-access.test.ts`: AD10: the org orders list only shows orders for events the caller can see |
| AD11 | Done (refunds, ledger and summary scoped to led events; event cancel stays owner-only) | `integration/refunds.test.ts`: AD11: a lead refunds orders of events they lead; a plain member gets 403; an event they cannot see is 404<br>`integration/refunds.test.ts`: AD11: a lead sees only ledger entries for events they lead, and the summary covers the same entries<br>`integration/refunds.test.ts`: AD11: leads still cannot cancel events (owner only) |
| AD12 | Done | `integration/webhooks.test.ts`: AD12: a lead creates and sees only their own webhooks; others are 404 to them<br>`integration/webhooks.test.ts`: AD12: lead webhooks get only events the creator leads at fire time; owner webhooks get everything |

## Assumptions

Every judgment call where SPEC.md is silent is recorded in [`DECISIONS.md`](../DECISIONS.md) as D1–D94, with the decision and its reason; nothing is decided only in code. The ones a hidden test is most likely to probe:

- Error precedence 401 → 404 (including resources in other orgs and events hidden by teams) → 403 → 400 → 409 → 402; bad JSON is reported only after the guards (D2, D45, D47).
- Unknown body fields are 400 (D33); Fastify's 415 becomes 400 `validation_error` (D3); bodies over 1 MB are 413 (D5).
- Pagination: default 50, above 100 capped, HMAC-signed keyset cursors scoped to the endpoint (D31).
- A pending order past `expires_at` reads as `expired` immediately; pay and cancel at the deadline follow D50.
- `remaining` excludes units owed to people on the waitlist (D74); comp tickets from CSV import do the same (D90).
- Event cancellation refunds only orders paid for more than 0 and fires one `order.refunded` per such order, then `event.cancelled` (D24, D65, D80).
- Covers are allowed on drafts and rejected on cancelled events (D91); import header names are case-insensitive, ticket type names are not (D89).
- Webhook hosts that do not resolve are rejected at registration (D81); `WEBHOOK_RETRY_BASE_SECONDS` accepts 0 and fractions (D88).

## Addendum playbook

When an addendum drops: log it below, then `/hk-change <text>`. The agent must: (1) list affected schema, errors, inventory paths, serializers and security surface; (2) run tests for a green baseline; (3) add a forward-only migration if needed; (4) build test-first; (5) update DECISIONS.md; (6) commit and push.

### Addenda log

| ID | Time (ET) | Summary | Affected | Status |
|---|---|---|---|---|
| A | 13:05 | Teams: nested teams, team-scoped event visibility, lead powers | schema (teams, team_memberships, events.team_id), errors, event serializer, every org event/order route, member removal | Built for phases 0-4 (AD1-AD10); AD11, AD12 wait for Phases 5, 8 |

### Change log

| Time (ET) | Change | IDs |
|---|---|---|
| 15:52 | /hk-ship from a fresh clone of 7030cd0: `docker compose up --build` healthy in 10 s, 25 smoke checks pass, data survives `docker compose restart`, `down -v` clean, 374/374 tests, repo public. Submission email still to send | N7 |
| 15:44 | Docs pass: README (API table with auth, request, responses and errors; project structure; links), ARCHITECTURE (current component diagram, data model incl. teams and covers, key decisions, change requests, known limits), HARNESS.md moved to the repo root and expanded, SPEC-NOTES requirement → tests table and Assumptions. N4-N6 Done | N4, N5, N6 |
| 15:40 | Load pass: autocannon 50 clients x 15 s on public list/detail, order detail, org orders, attendees (+?q=), ledger: p99 14-44 ms, 0 non-2xx; order creation p95 189 ms, 5,602 x 201, DB consistent. All must-pass checks (concurrency, security, Addendum A) pass against Docker. LOAD-1: missing index on webhook_deliveries.webhook_event_id made webhook DELETE O(n^2) (10k events: 5,572 ms -> 86 ms); migration 006. D94 | N1-N3, LOAD-1 |
| 15:31 | Security pass: 2,132-request attacker fuzz across all routes (field fuzz, SQLi, XSS, malformed and foreign IDs, auth and IDOR, mass assignment, traversal, leakage) found no 500s or leaks. Fixed SEC-1 (IPv4-compatible IPv6 and Azure metadata passed the SSRF check), SEC-2 (security headers on every response, no-store for authenticated ones), SEC-3 (request timeout actually enforced: 408 after 30 s). SEC-4 regression tests. ARCHITECTURE Security section. D93 | SEC-1..4, H9 |
| 15:21 | Phase 9 review fixes: public cover GET sends an ETag and answers If-None-Match with 304 without reading the bytes; unchanged covers are served from a 64 MiB in-memory LRU with one DB read per version (300 anonymous 5 MB GETs: health 50 ms during the burst, was 3.3 s); a multipart part named `file` counts as the file even without a filename; tests for HEAD, Content-Length, CSP, cover_url on every event response, concurrent uploads. D92 | CV1, CV4 |
| 15:12 | Phase 9: cover images. `PUT .../cover` (owner, staff; multipart `file`, PNG/JPEG by magic bytes, 5 MiB) replaces the cover under an event row lock; `GET /api/events/{id}/cover` serves published events' covers with the detected type, nosniff and `default-src 'none'`. Multipart reading shared with import (`src/http/multipart.ts`). D91 | CV1-CV4, AD9 |
| 15:07 | Phase 10 review fixes: text after a closing quote is now a row error (only an unclosed quote fails the file); import stock subtracts people still on the waitlist, matching public `remaining`; root README.md added (run, env, API table, tests). D90 | CI4, CI5, N4 |
| 14:59 | Phase 10: CSV import (`POST .../attendees/import`, multipart `file`) issuing comp tickets in one transaction with order-creation lock order; header any order/case, BOM stripped, UTF-8 only, row errors by data row, whole-file 409 sold_out, 413 over 1 MiB or 1,000 rows. Added @fastify/multipart (scoped to this route). D89 | CI1-CI6, AD9 |
| 14:52 | Phase 8 re-review fixes: compose env values are `${VAR:-default}` so graders can override ORDER_HOLD_SECONDS, WEBHOOK_RETRY_BASE_SECONDS and WEBHOOK_ALLOWED_HOSTS; WEBHOOK_RETRY_BASE_SECONDS accepts 0 and fractions; delivery closes the connection as soon as the status arrives. D88 | C4, H6 |
| 14:43 | Phase 8 review fixes: delivery runs as a fair pool (64 in flight, 4 per org) so one org's slow receivers cannot stall others; fireWebhooks key-shares webhook rows so a concurrent DELETE cannot fail a payment with 500; DNS for SSRF checks uses c-ares with a 3 s deadline instead of the libuv thread pool. D85-D87 | H5, H7, H9 |
| 14:32 | Phase 8: webhooks (create, list, delete, deliveries), transactional outbox fired from pay, free orders, refunds, event cancel, check-in and waitlist promotion; leased delivery worker with backoff; SSRF checks at registration and delivery with a pinned address; lead webhooks (AD12). Migration 005, ipaddr.js dependency. D80-D84. AT2 test data made deterministic after one unreproduced failure | H1-H9, AD12, R7, X3, W4, K1 |
| 14:17 | Phase 7 review fixes: CSV formulas after ';' or tab neutralised (D79); export streaming measured and not adopted (D79); tests for check-in racing refund and event cancel, q with cursor, foreign cursor, repeated params, empty list, limit clamp, raw CSV bytes, 2,500-row export, owner and no-team staff on team events | CX1, CX2, K1-K3, AT1-AT2, AD9 |
| 14:06 | Phase 7: check-in (one conditional UPDATE under the event key-share), attendee list with literal ?q= search, CSV export with formula neutralising and RFC 4180 quoting; ids never start with '-'. D76-D78 | K1-K3, AT1-AT2, CX1-CX2, AD9, AD10 |
| 14:00 | Phase 6 review fixes: rejoin is 409 before promotion (D73); remaining excludes units owed to waiting people, buyer reads promote, sweeper every 250 ms (D74); bulk promotion on a (ticket_type_id, seq) index, migration 004 (D75) | W1, W4, W6 |
| 13:49 | Phase 6: waitlist join/leave/position and promotion on every release (order cancel, refund, expiry sweeper, and before any public order). Order cancel and refund now lock ticket types FOR UPDATE. D69-D72 | W1-W6, R3, X2 |
| 13:42 | Phase 5 review fixes: invalid_order_state before the ticket-in-order 400 (D66), refund and cancel role re-checked under the event lock (D67), ledger entries carry org_id (D68) | R2, R5, R1, X3, L1 |
| 13:31 | Phase 5: refunds (POST /orgs/{orgId}/orders/{orderId}/refunds), ledger with summary, event cancellation. Lead refunds and lead-scoped ledger (AD11). D61-D65. Webhook firing (order.refunded, event.cancelled) waits for Phase 8; waitlist promotion waits for Phase 6 | R1-R7, L1-L3, X3, AD11 |
| 13:24 | Addendum A review fixes: event/team lock order no longer deadlocks with order creation (D58), team rights re-checked under the org lock (D59), malformed team and user ids are 404 not 500 (D60). Tests in tests/integration/team-races.test.ts | AD5, AD2, AD3, AD6 |
| 13:12 | Addendum A (teams) built for existing phases: migration 003 (teams, team_memberships, events.team_id), access.ts as the single visibility rule, team and team-member routes, tree constraints under the org lock, event team_id rules, org-removal cleanup, hidden events 404 on event, ticket-type and order routes, org event and order lists filtered. D51-D57. Unbuilt phases annotated | AD1-AD10 |
| 12:59 | hk-reviewer fixes: HIGH oversell at the expiry deadline fixed (pay and cancel share-lock ticket types before the order and read the clock after the locks, D50); missing card_number is invalid_card; ARCHITECTURE.md now names the real modules (consumedSql, expiry sweeper, lazy release). Note: remaining(), expireOverdue() and releaseInventoryAndPromoteWaitlist() named in this file's section 2 and Phase 4 GOTCHAS do not exist; release is lazy via consumedSql | P1, P2, X1, X2 |
| 12:51 | Pay, cancel, expiry sweeper (1 s, SKIP LOCKED) and order views landed. Pay and cancel lock event (KEY SHARE) then order; an overdue order is marked expired and committed before the 409. Card rules in D48. Waitlist promotion on release and order.paid webhooks still to come | P1-P5, X1-X2, V1-V3 |
| 12:46 | hk-reviewer fixes (D47): reused key with an invalid body is 400 before 409; replays survive event cancellation; clock read after locks (statement_timestamp) for sales window, holds and expires_at; ticket types matched by id and locked in byte order. Note: idempotency_keys.response_body is TEXT since migration 002; holds expire lazily via the inventory equation (no expireOverdue yet); idempotency key row is taken before the event lock | O5, O6, O8, I2, I3 |
| 12:36 | Orders and idempotency landed. Insert-first key in the order transaction; replay bodies stored as text (migration 002) so they match byte for byte. Lock order event (KEY SHARE) then ticket types by id; stock read after the locks. Ticket-type and max_per_order checks run after the key lookup (D45). Quantity-edit vs order race tested. order.paid for free orders waits for the webhook outbox | O1-O9, I1-I5, T5 |
| 12:29 | hk-reviewer fixes: years capped at 9998 so UTC output keeps its format; time zones stored in canonical casing (D44); added Lord_Howe/Sydney DST, limit clamp, concurrent publish and concurrent quantity PATCH tests. Note: T5 race also needs the Phase 4 order path to lock ticket types FOR UPDATE and re-read quantity after the lock | E2, E3, E4, E5, E9, T5 |
| 12:19 | Events and ticket types landed (luxon for zones). Description optional (D40); sales times need Z or +00:00, null clears (D41); NUL in text fields is 400, long or NUL login emails no longer 500 (D42); public `?org` rules (D43) | E1-E12, T1-T6 |
| 12:13 | hk-reviewer fixes: org list ordered by org creation (D39 replaces D37); add-member runs under the org lock with an owner re-check; insert and read are one statement (no 500 on a concurrent removal) | M3, M6 |
| 12:05 | Orgs and members landed. GET /api/orgs ordered by join time (D37). Member PATCH/DELETE lock the org row and check last_owner before re-checking the caller's role, so mutual demotion gives 200 + 409 (D38) | M1-M10 |
| 12:30 | hk-reviewer fixes: concurrent correct logins no longer get 429 (lock held through verify, failures-only recording); implausible login input is 401 not 400; threshold documented (D35, D36) | A4, A5 |
| 12:10 | Auth landed. Login limit uses a per-email advisory lock to count and reserve an attempt, so concurrent guesses cannot exceed 11 x 401 | A1-A9 |
| 11:55 | Shared pipeline landed: auth.ts (401), guards.ts membership (404) and role (403), then readBody/assertKnownFields (400). Every new route uses it and gets its own precedence test | C10, C11 |
| 11:45 | C6 changed to match SPEC.md: unknown body fields now 400, not ignored (D33). D22 kept after review | C6 |
| 11:30 | Phase 0 skeleton landed; C10, C11 enforced per route as routes land | C1-C9, C12 |
