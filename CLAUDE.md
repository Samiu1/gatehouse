# CLAUDE.md

You are building one app from a spec in a timed hackathon. The app will be graded by:
1. A hidden test suite that checks the spec exactly
2. Security review
3. Correctness under load
4. Architecture and documentation review

It must start with `docker compose up` from a fresh clone. No other steps. If that fails, the score is zero.

## Rule 1: The spec is a contract
- Match the spec exactly: route paths, HTTP methods, field names, casing, status codes, error shapes, ports.
- Do not rename, "improve" or add fields the spec did not ask for.
- If the spec is unclear, pick the most standard REST behavior, write it down in `docs/SPEC-NOTES.md` under Assumptions, and keep going. Do not stop to ask unless it blocks everything.
- Every requirement in `docs/SPEC-NOTES.md` has an ID (R1, R2, ...). Refer to IDs in commits and tests.

## Rule 2: Test first, always
- For each requirement: write a failing test named after its ID (example: `R3: rejects empty title with 400`), then implement, then run the tests.
- Cover the unhappy paths the hidden suite will check: missing fields, wrong types, unknown IDs (404), duplicates (409 if it fits), bad auth (401/403), empty lists.
- Never say a task is done unless you ran the tests and they passed. Paste the summary line of the test output.

## Rule 3: Default stack (use the spec's stack if it names one)
- Node 20 + TypeScript + Fastify
- Postgres 16 (SQLite only if the spec is tiny and single-user)
- Schema validation on every route (Fastify JSON schema or zod)
- Vitest + Supertest for tests
- Plain HTML + fetch for any UI, served by the same app, unless the spec asks for more
- One `docker-compose.yml`: `app` + `db`, healthchecks, `depends_on: condition: service_healthy`, migrations run on app start
- Read config from env vars with safe defaults set in compose, so no `.env` file is needed

## Rule 4: Security baseline (always on)
- Validate and size-limit all input. Reject unknown fields if the spec allows it.
- Parameterized queries only. No string-built SQL.
- Hash passwords with bcrypt or argon2. Never return password hashes.
- Auth checks on every protected route, including ownership checks (user A cannot read or change user B's data).
- Error responses never leak stack traces or SQL.
- No secrets committed. Dev defaults only in compose.
- Basic rate limit on auth and write routes if it does not break the spec.

## Rule 5: Correctness under load
- Use DB transactions or row locks for anything that can race: counters, stock, bookings, balances, unique claims.
- Put unique constraints in the DB, not only in code.
- Add indexes for every lookup and filter column.
- Paginate list endpoints if the spec allows it. Avoid N+1 queries.
- Use a DB connection pool.

## Rule 6: Small steps, frequent commits
- One requirement per commit. Message format: `R4: add PATCH /items/:id`.
- Push to the public GitHub repo at least every hour.

## Rule 7: Docs stay current
- `README.md`: what it is, `docker compose up`, the URL, how to run tests, the API table.
- `docs/ARCHITECTURE.md`: components, data model, key decisions and tradeoffs, how security and concurrency are handled.
- `docs/SPEC-NOTES.md`: requirements list with status, assumptions, change log.
- Update them when a requirement lands, not at the end.

## Workflow commands
- `/hk-plan` once at the start
- `/hk-story R<n>` for each requirement
- `/hk-change` when new requirements arrive mid-event
- `/hk-security` and `/hk-load` in the afternoon
- `/hk-ship` before every push after lunch, and at the end
- `/hk-docs` near the end
- Use the `hk-reviewer` subagent after every 3 to 4 requirements

## Things to never do
- Never rewrite working code when a change request arrives. Extend it.
- Never skip the fresh-clone check before the final push.
- Never mark something done without test output.
