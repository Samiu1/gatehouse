<a id="readme-top"></a>

# Gatehouse

A multi-tenant event ticketing API. Organizations run events and sell tickets; buyers order, pay, join waitlists and get refunds; staff check people in and import or export attendees.

## About the project

Built to the hackathon spec in [`SPEC.md`](SPEC.md), plus Addendum A (teams). Requirement IDs, statuses and assumptions are in [`docs/SPEC-NOTES.md`](docs/SPEC-NOTES.md). Design decisions are in [`DECISIONS.md`](DECISIONS.md).

### Built with
- Node 20 (container), TypeScript, Fastify 5
- Postgres 16 (`pg` with a connection pool)
- Vitest (integration tests via `app.inject` against a real Postgres)
- Docker Compose

## Quick start

### Prerequisites
- Docker with Docker Compose

### Run

```bash
docker compose up
```

The API is at **http://localhost:8080/api**. Health check: `GET http://localhost:8080/api/health`.

Migrations run on app start. No `.env` file is needed: compose sets dev defaults, and each tunable can be overridden from the shell, for example:

```bash
WEBHOOK_ALLOWED_HOSTS=receiver WEBHOOK_RETRY_BASE_SECONDS=0.5 ORDER_HOLD_SECONDS=30 docker compose up
```

| Variable | Default | Meaning |
|---|---|---|
| `ORDER_HOLD_SECONDS` | 600 | How long a pending order holds its tickets |
| `WEBHOOK_RETRY_BASE_SECONDS` | 2 | Webhook retry wait is `base × 2^(attempt − 1)`; 0 and fractions allowed |
| `WEBHOOK_ALLOWED_HOSTS` | (empty) | Comma-separated hostnames exempt from the SSRF block (exact, case-insensitive) |

## Usage

```bash
B=http://localhost:8080/api
TOKEN=$(curl -s $B/auth/register -H 'content-type: application/json' \
  -d '{"email":"ann@example.com","password":"correct-horse-1","name":"Ann"}' | jq -r .token)
curl -s $B/orgs -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Acme","slug":"acme"}'
```

All errors have the shape `{"error":{"code":"...","message":"..."}}`. Checks run in the order 401, 404, 403, 400, 409.

## API reference

All paths are under `/api`. Auth is `Authorization: Bearer <token>` from register or login. "Owner" and "staff" are org roles; a team lead is staff who leads a team (Addendum A). Every error is `{"error":{"code","message"}}`, checked in the order 401 → 404 → 403 → 400 → 409; every route can also return 401 (`unauthenticated`), 404 (`not_found`, including other orgs' and hidden events' resources) and 400 (`validation_error`) where it takes input. Lists take `?limit=` (default 50, values above 100 are capped at 100) and `?cursor=` and return `{items, next_cursor}`.

**Auth, orgs, members, teams**

| Method | Path | Auth | Request | Success | Notable errors |
|---|---|---|---|---|---|
| GET | `/health` | None | | `200 {status}` | |
| POST | `/auth/register` | None | `email`, `password` (10–1,024), `name` | `201 {user, token}` | 409 `email_taken` |
| POST | `/auth/login` | None | `email`, `password` | `200 {user, token}` | 401 `unauthenticated`, 429 `rate_limited` |
| POST | `/auth/logout` | Any user | | `204` | |
| GET | `/me` | Any user | | `200 {user}` | |
| POST | `/orgs` | Any user | `name`, `slug` | `201 {org}` (caller becomes owner) | 409 `slug_taken` |
| GET | `/orgs` | Any user | | `200` list of orgs with the caller's `role` | |
| GET | `/orgs/{orgId}` | Member | | `200 {org}` | |
| GET | `/orgs/{orgId}/members` | Member | | `200` list of `{user, role}` | |
| POST | `/orgs/{orgId}/members` | Owner | `email`, `role` | `201 {user, role}` | 403, 404 unknown user, 409 `already_member` |
| PATCH | `/orgs/{orgId}/members/{userId}` | Owner | `role` | `200 {user, role}` | 403, 409 `last_owner` |
| DELETE | `/orgs/{orgId}/members/{userId}` | Owner | | `204` | 403, 409 `last_owner` |
| GET | `/orgs/{orgId}/teams` | Member | | `200` list of teams | |
| POST | `/orgs/{orgId}/teams` | Owner, team lead | `name`, `parent_team_id?` | `201 {team}` | 403, 400 `team_too_deep` |
| PATCH | `/orgs/{orgId}/teams/{teamId}` | Owner, lead of the team | `name?`, `parent_team_id?` | `200 {team}` | 403, 400 `team_cycle` / `team_too_deep` |
| DELETE | `/orgs/{orgId}/teams/{teamId}` | Owner, lead of the team | | `204` | 403, 409 `team_not_empty` |
| GET | `/orgs/{orgId}/teams/{teamId}/members` | Member | | `200` list of `{team_id, user, role}` | |
| POST | `/orgs/{orgId}/teams/{teamId}/members` | Owner, lead of the team | `user_id`, `role` (lead/member) | `201 {team_id, user, role}` | 403, 409 `already_member` |
| DELETE | `/orgs/{orgId}/teams/{teamId}/members/{userId}` | Owner, lead of the team | | `204` | 403 |

**Events and ticket types**

| Method | Path | Auth | Request | Success | Notable errors |
|---|---|---|---|---|---|
| POST | `/orgs/{orgId}/events` | Owner, staff | `title`, `description`, `timezone`, `starts_at_local`, `ends_at_local`, `team_id?` | `201 {event}` (draft) | 400 `invalid_local_time`, 403 |
| GET | `/orgs/{orgId}/events` | Member | | `200` list, all statuses | |
| GET | `/orgs/{orgId}/events/{eventId}` | Member | | `200 {event, ticket_types}` | |
| PATCH | `/orgs/{orgId}/events/{eventId}` | Owner, staff | any create field | `200 {event}` | 409 `event_cancelled` |
| POST | `/orgs/{orgId}/events/{eventId}/publish` | Owner, staff | | `200 {event}` | 409 `no_ticket_types`, `event_cancelled` |
| POST | `/orgs/{orgId}/events/{eventId}/cancel` | Owner | | `200 {event}` (voids, refunds, clears waitlist) | 403, 409 `event_cancelled` |
| POST | `/orgs/{orgId}/events/{eventId}/ticket-types` | Owner, staff | `name`, `price_cents`, `quantity`, `max_per_order?`, `sales_start?`, `sales_end?` | `201 {ticket_type}` | 409 `event_cancelled` |
| PATCH | `/orgs/{orgId}/events/{eventId}/ticket-types/{ttId}` | Owner, staff | any create field | `200 {ticket_type}` | 409 `quantity_below_sold`, `event_cancelled` |
| GET | `/events` | None | `?org={slug}` | `200` list of published events | |
| GET | `/events/{eventId}` | None | | `200 {event, ticket_types}` (published only) | |

**Orders, payments, refunds, ledger, waitlist**

| Method | Path | Auth | Request | Success | Notable errors |
|---|---|---|---|---|---|
| POST | `/events/{eventId}/orders` | Any user | `items: [{ticket_type_id, quantity}]`, `Idempotency-Key` header | `201 {order, tickets}` (pending, or paid if free) | 400 `max_per_order_exceeded`, 409 `sold_out` / `sales_closed` / `idempotency_conflict` |
| GET | `/orders/{orderId}` | Buyer, or owner/staff of the org | | `200 {order, tickets}` | |
| POST | `/orders/{orderId}/pay` | Buyer | `card_number` | `200 {order, tickets}` | 400 `invalid_card`, 402 `payment_declined`, 403, 409 `invalid_order_state` |
| POST | `/orders/{orderId}/cancel` | Buyer | | `200 {order}` | 403, 409 `invalid_order_state` |
| GET | `/me/orders` | Any user | | `200` list of own orders | |
| GET | `/me/tickets` | Any user | | `200` list of tickets held by the caller's email | |
| GET | `/orgs/{orgId}/orders` | Owner, staff | | `200` list of the org's orders | |
| POST | `/orgs/{orgId}/orders/{orderId}/refunds` | Owner | `ticket_ids: [...]`, `Idempotency-Key` header | `201 {refund, order}` | 403, 409 `invalid_order_state` / `already_refunded` / `ticket_checked_in` |
| GET | `/orgs/{orgId}/ledger` | Owner, team lead (own events) | | `200 {items, next_cursor, summary}` | 403 |
| POST | `/events/{eventId}/ticket-types/{ttId}/waitlist` | Any user | | `201 {position}` | 409 `not_sold_out` / `already_on_waitlist` |
| DELETE | `/events/{eventId}/ticket-types/{ttId}/waitlist` | Any user | | `204` | 404 if not on the list |
| GET | `/events/{eventId}/ticket-types/{ttId}/waitlist/me` | Any user | | `200 {position}` | 404 if not on the list |

**Check-in, attendees, CSV, covers, webhooks**

| Method | Path | Auth | Request | Success | Notable errors |
|---|---|---|---|---|---|
| POST | `/orgs/{orgId}/events/{eventId}/check-in` | Owner, staff | `code` | `200 {ticket}` | 404 unknown code, 409 `already_checked_in` / `ticket_void` |
| GET | `/orgs/{orgId}/events/{eventId}/attendees` | Owner, staff | `?q=` name or email | `200` list of tickets (no codes) | |
| POST | `/orgs/{orgId}/events/{eventId}/attendees/import` | Owner, staff | multipart `file`: CSV `email,name,ticket_type` | `200 {imported, errors: [{row, reason}]}` | 409 `sold_out` / `event_cancelled`, 413 `payload_too_large` |
| GET | `/orgs/{orgId}/events/{eventId}/attendees.csv` | Owner, staff | | `200 text/csv` (formula-safe) | |
| PUT | `/orgs/{orgId}/events/{eventId}/cover` | Owner, staff | multipart `file`: PNG or JPEG, max 5 MB | `200 {cover_url}` | 400 `unsupported_media_type`, 409 `event_cancelled`, 413 |
| GET | `/events/{eventId}/cover` | None | | `200` image bytes (published events), ETag/304 | |
| POST | `/orgs/{orgId}/webhooks` | Owner, team lead | `url`, `events: [...]` | `201 {webhook, secret}` (secret shown only here) | 403, 400 for blocked URLs |
| GET | `/orgs/{orgId}/webhooks` | Owner, team lead (own) | | `200` list, without secrets | 403 |
| DELETE | `/orgs/{orgId}/webhooks/{webhookId}` | Owner, team lead (own) | | `204` | 403 |
| GET | `/orgs/{orgId}/webhooks/{webhookId}/deliveries` | Owner, team lead (own) | | `200` list of attempts with `status_code` and `created_at` | 403 |

Webhook deliveries are signed: `X-Gatehouse-Timestamp` and `X-Gatehouse-Signature: sha256=<hex HMAC of "timestamp.body">`. Event types: `order.paid`, `order.refunded`, `ticket.checked_in`, `waitlist.promoted`, `event.cancelled`.

## Testing

```bash
npm ci
npm run test:db   # throwaway Postgres 16 on 127.0.0.1:55432 (tmpfs)
npm test          # vitest run
```

Tests are named by requirement ID (for example `CI5: ...`) and cover the unhappy paths: 401/403/404, validation, duplicates, races and limits. 374 tests in 23 files; `docs/SPEC-NOTES.md` maps every requirement to its tests. Security (`SEC-*`) and load (`LOAD-*`) regression tests are in `tests/integration/security.test.ts` and `load.test.ts`.

## Project structure

```
src/
  app.ts, server.ts        Fastify app (routes, hooks) and process entry (workers, shutdown)
  config.ts                env vars with defaults
  db/                      pg pool + withTx, migration runner
  http/                    auth, errors, validation, multipart, pagination, serializers, CSV
  routes/                  one thin plugin per area
  services/                business rules, locks and SQL (access.ts = team visibility)
  workers/                 hold expiry + waitlist sweeper, webhook delivery
migrations/                forward-only SQL, applied on start
tests/                     unit/ and integration/ (one file per area), helpers/
docs/                      ARCHITECTURE.md, SPEC-NOTES.md, templates
.claude/, CLAUDE.md        the agent harness (see HARNESS.md)
scripts/export-logs.sh     session log export into logs/
```

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): components, data model, lock order, security, concurrency and performance (with load results), change requests, known limits.
- [`DECISIONS.md`](DECISIONS.md): every judgment call where the spec was silent (D1–D94).
- [`docs/SPEC-NOTES.md`](docs/SPEC-NOTES.md): every requirement with status and its tests, and the change log.
- [`HARNESS.md`](HARNESS.md): the agent setup used to build this.

## Architecture and decisions

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for modules, the data model, the lock order and how security and concurrency are handled. Each decision and its reason is in [`DECISIONS.md`](DECISIONS.md).

## Security

- Passwords hashed with scrypt; session tokens stored only as SHA-256 hashes.
- Every protected route checks membership, role and team visibility; other orgs' and hidden events' resources are 404.
- Parameterized SQL only; unknown body fields rejected; size limits on every body and upload.
- Webhook URLs are checked against loopback, private, link-local and metadata addresses at registration and at delivery, and delivery connects only to the checked address.
- CSV export neutralises spreadsheet formulas; errors never include stack traces or SQL.

## Performance and concurrency

- Inventory, payments, refunds, waitlist promotion, check-in and imports run in transactions with one global lock order (event, ticket types by id, orders, tickets, waitlist), so concurrent buyers cannot oversell and nothing deadlocks.
- Unique constraints and idempotency keys are enforced in the database.
- Webhooks use a transactional outbox and a background worker with leased, fair delivery.
- Cover images live in Postgres; the public GET answers revalidation with 304 and serves unchanged covers from a 64 MB in-memory cache.

## Known limits

- Rate limiting covers login only; registration and other writes are unlimited.
- Background workers run inside the app process (safe with several replicas thanks to `SKIP LOCKED`, but not tuned for it).
- Order creation for one ticket type serialises on its row lock (about 370 orders/s on a laptop), the price of never overselling.
- Cover images are stored in Postgres (max 5 MB each); the cover cache is per process.
- Webhook URLs whose host does not resolve are rejected at registration.

More detail: [Known limits in ARCHITECTURE](docs/ARCHITECTURE.md#known-limits).
