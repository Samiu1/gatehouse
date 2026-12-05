<a id="readme-top"></a>

# Gatehouse

A multi-tenant event ticketing API. Organizations run events and sell tickets; buyers order, pay, join waitlists and get refunds; staff check people in and import or export attendees.

## About the project

Built to the hackathon spec in [`SPEC.md`](SPEC.md), plus Addendum A (teams). Requirement IDs, statuses and assumptions are in [`docs/SPEC-NOTES.md`](docs/SPEC-NOTES.md). Design decisions are in [`DECISIONS.md`](DECISIONS.md).

### Built with
- Node 22, TypeScript, Fastify 5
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

All paths are under `/api`. "Owner" and "staff" are org roles; a team lead is staff who leads a team (Addendum A).

| Method | Path | Who |
|---|---|---|
| GET | `/health` | Anyone |
| POST | `/auth/register` | Anyone |
| POST | `/auth/login` | Anyone |
| POST | `/auth/logout` | Authenticated |
| GET | `/me` | Authenticated |
| POST | `/orgs` | Authenticated |
| GET | `/orgs` | Authenticated |
| GET | `/orgs/{orgId}` | Member |
| GET, POST | `/orgs/{orgId}/members` | Member (GET), owner (POST) |
| PATCH, DELETE | `/orgs/{orgId}/members/{userId}` | Owner |
| GET, POST | `/orgs/{orgId}/teams` | Member (GET), owner or team lead (POST) |
| PATCH, DELETE | `/orgs/{orgId}/teams/{teamId}` | Owner or a lead of the team |
| GET, POST | `/orgs/{orgId}/teams/{teamId}/members` | Member (GET), owner or a lead of the team (POST) |
| DELETE | `/orgs/{orgId}/teams/{teamId}/members/{userId}` | Owner or a lead of the team |
| GET, POST | `/orgs/{orgId}/events` | Member (GET), owner, staff (POST) |
| GET, PATCH | `/orgs/{orgId}/events/{eventId}` | Member (GET), owner, staff (PATCH) |
| POST | `/orgs/{orgId}/events/{eventId}/publish` | Owner, staff |
| POST | `/orgs/{orgId}/events/{eventId}/cancel` | Owner |
| POST | `/orgs/{orgId}/events/{eventId}/ticket-types` | Owner, staff |
| PATCH | `/orgs/{orgId}/events/{eventId}/ticket-types/{ttId}` | Owner, staff |
| GET | `/events`, `/events/{eventId}` | Anyone (published events) |
| POST | `/events/{eventId}/orders` | Authenticated (`Idempotency-Key` header) |
| GET | `/orders/{orderId}` | Buyer, or owner or staff of the event's org |
| POST | `/orders/{orderId}/pay`, `/orders/{orderId}/cancel` | Buyer |
| GET | `/me/orders`, `/me/tickets` | Authenticated |
| GET | `/orgs/{orgId}/orders` | Owner, staff |
| POST | `/orgs/{orgId}/orders/{orderId}/refunds` | Owner (`Idempotency-Key` header) |
| GET | `/orgs/{orgId}/ledger` | Owner, team lead (own events) |
| POST, DELETE | `/events/{eventId}/ticket-types/{ttId}/waitlist` | Authenticated |
| GET | `/events/{eventId}/ticket-types/{ttId}/waitlist/me` | Authenticated |
| POST | `/orgs/{orgId}/events/{eventId}/check-in` | Owner, staff |
| GET | `/orgs/{orgId}/events/{eventId}/attendees` | Owner, staff |
| POST | `/orgs/{orgId}/events/{eventId}/attendees/import` | Owner, staff (multipart `file`) |
| GET | `/orgs/{orgId}/events/{eventId}/attendees.csv` | Owner, staff |
| PUT | `/orgs/{orgId}/events/{eventId}/cover` | Owner, staff (multipart `file`, PNG or JPEG, max 5 MB) |
| GET | `/events/{eventId}/cover` | Anyone (published events) |
| GET, POST | `/orgs/{orgId}/webhooks` | Owner, team lead (own webhooks) |
| DELETE | `/orgs/{orgId}/webhooks/{webhookId}` | Owner, team lead (own webhooks) |
| GET | `/orgs/{orgId}/webhooks/{webhookId}/deliveries` | Owner, team lead (own webhooks) |

Lists are paginated with `?limit=` and `?cursor=` and return `{items, next_cursor}`.

## Testing

```bash
npm ci
npm run test:db   # throwaway Postgres 16 on 127.0.0.1:55432 (tmpfs)
npm test          # vitest run
```

Tests are named by requirement ID (for example `CI5: ...`) and cover the unhappy paths: 401/403/404, validation, duplicates, races and limits.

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

## Known limits and roadmap

- Open items are tracked in [`docs/SPEC-NOTES.md`](docs/SPEC-NOTES.md).
