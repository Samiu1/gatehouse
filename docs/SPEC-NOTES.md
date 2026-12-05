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
| N4 | Root README.md: architecture, how to run tests, known limitations. | Todo |
| N5 | Root HARNESS.md describes the agent setup and where harness files live. Files committed. | Todo |
| N6 | Root DECISIONS.md complete. | Todo |
| N7 | `docker compose down -v && docker compose up --build` -> health 200 in < 60 s. Restart keeps data. Repo public. Emailed. | Todo |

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

## Addendum playbook

When an addendum drops: log it below, then `/hk-change <text>`. The agent must: (1) list affected schema, errors, inventory paths, serializers and security surface; (2) run tests for a green baseline; (3) add a forward-only migration if needed; (4) build test-first; (5) update DECISIONS.md; (6) commit and push.

### Addenda log

| ID | Time (ET) | Summary | Affected | Status |
|---|---|---|---|---|
| A | 13:05 | Teams: nested teams, team-scoped event visibility, lead powers | schema (teams, team_memberships, events.team_id), errors, event serializer, every org event/order route, member removal | Built for phases 0-4 (AD1-AD10); AD11, AD12 wait for Phases 5, 8 |

### Change log

| Time (ET) | Change | IDs |
|---|---|---|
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
