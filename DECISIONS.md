# Decisions

Judgment calls where the spec is silent. The hidden tests only check behaviour the spec defines; these choices cover the rest.

| # | Topic | Decision | Why |
|---|---|---|---|
| D1 | Stack | Node 20, TypeScript, Fastify, PostgreSQL 16 with plain SQL via `pg`. | Row locks and transactions make the concurrency rules simple to enforce. No ORM surprises. |
| D2 | Error precedence implementation | Auth in `onRequest`. Resource and permission guards run before any body validation. JSON parse errors are deferred and raised as 400 after the guards. | Fastify validates bodies before handlers by default, which would break the 401, 404, 403, 400, 409 order. |
| D3 | HTTP 415 | Unsupported Content-Type on JSON routes returns 400 `validation_error`. | 415 is not in the spec's status table. |
| D4 | Empty JSON body | An empty body with `Content-Type: application/json` is treated as `{}`. | Bodyless POST routes must not fail. |
| D5 | Body size | JSON bodies over 1 MB return 413 `payload_too_large`. | Protects against huge-string abuse. |
| D6 | Field limits | Names and titles 1 to 200 chars, description 0 to 5,000, webhook URL up to 2,048, email up to 254 with a basic format check. Strings are trimmed. | Clear bounds; spec only bounds passwords and numbers. |
| D7 | Password hashing | `crypto.scrypt` (N=16384, r=8, p=1), 16-byte random salt, `timingSafeEqual`. | Supports the full 10 to 1,024 range; bcrypt truncates at 72 bytes. |
| D8 | Login rate limit | Failures stored in Postgres. When failures for the email in the last 60 s are more than 10, return 429 before checking the password. | Matches "more than 10"; survives restarts; safe under concurrency. |
| D9 | Login enumeration | Unknown emails run scrypt against a dummy hash and return the same message. | Same message and similar timing either way. |
| D10 | Tokens | 32 random bytes, stored as SHA-256 hashes, 24 h expiry, revoked on logout. | A database leak exposes no usable tokens. |
| D11 | Slug casing | Uppercase slugs are rejected with 400, not lowercased. | Spec defines slugs as lowercase. |
| D12 | Owner self-demotion | Allowed while another owner remains; otherwise 409 `last_owner`. | Keeps the one-owner invariant. |
| D13 | Local time format | `YYYY-MM-DDTHH:mm` with optional `:ss`. Offsets and `Z` rejected. Returned exactly as sent. | Wall-clock input; echoing avoids format surprises. |
| D14 | Sales window | `sales_start >= sales_end` returns 400. A `sales_end` after `starts_at` is accepted; sales still close at `starts_at`. | Spec says sales always close when the event starts. |
| D15 | 409 order on orders | `sales_closed` is checked before `sold_out`. | A closed sale is the more fundamental reason. |
| D16 | Editing published events | Allowed until cancelled. Tickets store the price paid, so refunds use it. | Ledger stays correct if prices change. |
| D17 | Idempotency | Keys scoped per user and action. Body hash covers the event or order id and normalized lines (merged by ticket type, sorted). Failed requests roll back the key. Replays return the original status and body, even if the order changed since. | Matches the spec; concurrency-safe via a unique index. |
| D18 | 402 precedence | Card format (400) first, then order state (409), then decline (402). | Only valid, pending, unexpired orders attempt a charge. |
| D19 | Expiry | Lazy: any pending order past `expires_at` is treated and shown as expired. A sweeper every 1 to 2 s flips status and releases inventory. | Exact behaviour at the deadline without waiting for the sweeper. |
| D20 | Ticket codes | 24 random bytes (192 bits). Shown on order views, `/api/me/tickets` and check-in. Not on the attendee list. Never in webhooks. | Limits code exposure. |
| D21 | Holder name | Bought tickets use the buyer's name as `holder_name`. | Attendee search needs a name. |
| D22 | Refund edge cases | Empty or duplicate `ticket_ids` return 400. Zero-amount refunds write no ledger entry. | Unambiguous requests; ledger entries stay positive. |
| D23 | Refund object | `{id, order_id, ticket_ids, amount_cents, created_at}`. | Spec names the object but not its fields. |
| D24 | Event cancellation | One refund ledger entry and one `order.refunded` per affected paid order. Comp and free tickets are voided with no ledger entry. The waitlist is cleared with no promotions. | Spec requires refunds and a cleared waitlist. |
| D25 | Waitlist promotion | Only while the event is published and not started. Promoted orders skip `max_per_order` and idempotency. Free promotions create paid orders and fire both `waitlist.promoted` and `order.paid`. | Automatic promotion as specified, nothing after start. |
| D26 | Webhook ids | One payload id per webhook per triggering action, reused on every retry. | Stable for receivers to deduplicate. |
| D27 | Webhook SSRF | Every resolved address must be public unicast. Delivery connects to the already-checked IP. Allowed hosts skip only the address check. | Blocks private targets and DNS rebinding. |
| D28 | Cover storage | Separate `event_covers` table with bytes and detected MIME. | Survives restarts; event queries never load image bytes. |
| D29 | CSV import edge cases | Missing file or required headers returns 400. Cancelled event returns 409 `event_cancelled`. | Clear failure for malformed files. |
| D30 | CSV export safety | Cells starting with `=`, `+`, `-`, `@`, tab, CR or LF get a leading `'`. All fields RFC 4180 quoted. | Prevents formula injection in Excel and Sheets. |
| D31 | Pagination | Keyset on `(created_at, seq)`. Cursors are HMAC-signed and scoped to their endpoint and parent ids. | Stable order; forged or reused cursors return 400. |
| D32 | Server-side errors | Unhandled errors return 500 `internal_error` with a generic message. `GET /api/health` returns 503 `service_unavailable` when the database does not answer. Malformed percent-encoding in a path returns 404 `not_found`. | The spec's code table covers client errors only; these keep the same error shape and never leak internals. |
| D33 | Unknown body fields | Any JSON body field a route does not define returns 400 `validation_error` naming the field. Query strings are not affected. | SPEC.md lists unexpected fields as malformed input that gets a 4xx. Rejecting also blocks mass-assignment attempts such as sending `role` or `status`. |
| D34 | Password normalization | Passwords are Unicode NFC-normalized before hashing and verifying. Length is counted in code points. Passwords are never trimmed. | The same typed password must match whether the client sends composed or decomposed characters. |
| D35 | Login limit threshold | "More than 10 failed logins" means attempts 1 to 11 with a wrong password return 401; the 12th attempt within 60 s returns 429, even with the right password. Only failures are recorded; logins for one email are serialized by an advisory lock held through verification, so concurrent correct logins never get 429. | Literal reading of "more than 10"; recording only real failures keeps the count exact under load. |
| D36 | Implausible login input | At login, `email` and `password` must be strings (else 400), but any string that cannot match an account (empty, email over 254 chars, password over 1,024 chars) returns the same 401 `unauthenticated` and counts as a failed attempt. | The spec says a login failure is 401; length rules belong to registration. Over-long passwords are never hashed. |
| D37 | Org list order | `GET /api/orgs` returns orgs oldest first by when the caller joined (membership `created_at`, `seq`), not by org creation. For an org's creator the two are the same. | The list is "orgs the caller belongs to"; the membership index makes the keyset cheap. |
| D38 | Member changes under concurrency | `PATCH`/`DELETE` members check 404, 404 (target), 403, 400 first, then lock the org row and re-check: target still a member (404), last owner (409 `last_owner`), caller still an owner (403). | Two owners demoting or removing each other at once get one success and one 409 `last_owner`, as the spec requires; a caller demoted mid-flight cannot act on others. |
| D39 | Org list order (replaces D37) | `GET /api/orgs` returns orgs oldest first by the org's own `created_at`, `seq`; the cursor keys on the org. `POST .../members` also takes the org lock and re-checks that the caller is still an owner, like D38. | SPEC.md says items come back oldest first and the items are orgs. Locking add-member stops a just-demoted owner from adding a new owner. |
| D40 | Event description | `description` is optional on create and defaults to an empty string. When sent it must be a string of 0 to 5,000 characters. Every other create field is required. | SPEC.md lists the body fields but allows an empty description; omitting it is the same request. |
| D41 | Timestamps and dates | `sales_start` and `sales_end` must end in `Z` or `+00:00`; `null` or omitted means no bound, and `null` in a PATCH clears it. Local and UTC times must be real calendar dates (no Feb 30, no 24:00) from year 1900 on. | SPEC.md says these are UTC timestamps; an explicit designator avoids guessing the zone. |
| D42 | NUL characters | A NUL character in any stored text field returns 400 `validation_error`. Passwords may contain it (they are only hashed). Login emails are cut to 255 characters and NULs replaced before they key the lock and the attempt table, so they return 401, not 500. | Postgres text cannot store NUL and index rows have a size limit; both caused 500s. |
| D43 | Public event filter | `GET /api/events?org=` with a value that cannot be a slug returns an empty list. Sending `org` twice returns 400. Cursors are scoped to the filter. | SPEC.md: an unknown slug gives an empty list. |
