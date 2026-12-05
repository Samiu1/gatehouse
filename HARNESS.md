# Harness

This app was built during the event by Claude Code driven by a harness written beforehand. The harness is general-purpose: rules, slash commands, a reviewer subagent, a stop hook, a Docker reference skill and doc templates. None of it was written for this spec. This file explains each part, where it lives, and how it kept the work test-first.

## Where the harness files live

| File | What it is |
|---|---|
| [`CLAUDE.md`](CLAUDE.md) | Standing rules, loaded into every session |
| [`.claude/commands/hk-*.md`](.claude/commands) | The seven slash commands (workflow steps) |
| [`.claude/agents/hk-reviewer.md`](.claude/agents/hk-reviewer.md) | Read-only reviewer subagent |
| [`.claude/hooks/stop-tests.sh`](.claude/hooks/stop-tests.sh) | Stop hook: runs the suite before the agent may end a turn |
| [`.claude/settings.json`](.claude/settings.json) | Wires the stop hook and pre-approves safe commands (npm, docker compose, git add/commit, curl) |
| [`.claude/skills/hk-ship-reference/SKILL.md`](.claude/skills/hk-ship-reference/SKILL.md) | Reference for Dockerfile, compose healthchecks and migrations-on-start |
| [`docs/*.template.md`](docs) | Templates for README, ARCHITECTURE and SPEC-NOTES |
| [`scripts/export-logs.sh`](scripts/export-logs.sh) | Copies the Claude Code session logs into `logs/` with API keys and personal data redacted |
| [`logs/`](logs) | The exported session logs of this build |

## How the parts connect

```mermaid
flowchart LR
  Me([Me]) -->|types /hk-* commands| CC[Claude Code agent]
  Rules["CLAUDE.md<br/>7 standing rules"] -->|loaded every session| CC
  CC --> Cmds["Slash commands<br/>hk-plan, hk-story, hk-change,<br/>hk-security, hk-load, hk-docs, hk-ship"]
  CC -->|after each phase| Rev["hk-reviewer subagent<br/>read-only judge"]
  Rev -->|ranked gaps| CC
  CC -->|reads for Docker setup| Skill["hk-ship-reference skill"]
  CC -->|tries to end turn| Hook["Stop hook<br/>stop-tests.sh runs npm test"]
  Hook -->|tests fail: blocked| CC
  CC -->|writes| Repo[("Repo: code, tests,<br/>SPEC-NOTES, DECISIONS, ARCHITECTURE")]
  Repo --> Logs["export-logs.sh<br/>session logs to logs/"]
  Repo -->|git push| GH[("Public GitHub repo")]
```

## The rules (CLAUDE.md)

1. **The spec is a contract.** Exact paths, methods, field names, status codes, error shapes and port. Where the spec is silent, pick standard REST behaviour and write it down (here: `DECISIONS.md`, D1–D94).
2. **Test first, always.** For each requirement, write a failing test named by its ID, implement, run the suite. Nothing is "done" without pasted test output.
3. **Default stack** unless the spec names one: Node + TypeScript + Fastify, Postgres 16, Vitest, one `docker-compose.yml` with healthchecks and migrations on start, config from env with safe compose defaults.
4. **Security baseline:** validate and size-limit input, parameterized SQL only, hashed passwords, auth and ownership on every protected route, no stack traces or SQL in errors, no committed secrets.
5. **Correctness under load:** transactions and row locks for anything that races, unique constraints in the database, indexes for every lookup, a connection pool.
6. **Small steps:** one requirement group per commit (`R4: add PATCH /items/:id`), pushed regularly.
7. **Docs stay current:** README, ARCHITECTURE and SPEC-NOTES are updated when a requirement lands, not at the end.

## The slash commands

| Command | When | What it makes the agent do |
|---|---|---|
| `/hk-plan` | Once, when the spec drops | Read the spec twice and write `docs/SPEC-NOTES.md`: every requirement as an ID (A1, O5, H9…) with status, the schema, the error matrix, gotchas and a timeboxed build order. No app code. |
| `/hk-story <IDs>` | Per requirement group | Quote the spec lines; write failing tests named by ID (happy path and every error case); run them and confirm they fail for the right reason; implement the smallest passing code; run the full suite; update SPEC-NOTES; commit `IDs: description`. `/hk-story skeleton` builds compose, DB, migrations, health and the first test. |
| `/hk-change <text>` | When an addendum arrives | Add new IDs and a change-log entry, mark changed requirements instead of deleting them, extend working code rather than rewriting it. Used for Addendum A (teams, AD1–AD12). |
| `/hk-security` | After the features | Attack every route: missing, wrong-type, huge and empty fields; SQL injection; XSS; malformed and foreign IDs; no, bad, expired and other users' tokens; path traversal; mass assignment; error leakage; secrets. Each finding gets a failing `SEC-<n>` test, then a fix. |
| `/hk-load` | After security | autocannon on the read paths, 50–100 concurrent competing writes, then check database state. Each problem gets a failing `LOAD-<n>` test, then a lock, constraint or index. |
| `/hk-docs` | Near the end | README, ARCHITECTURE, SPEC-NOTES (statuses and test names per requirement), this file, and the log export. |
| `/hk-ship` | Before pushes after lunch and at the end | Commit, `docker compose down -v`, fresh `git clone` of the committed state, `docker compose up -d --build`, wait for healthy, run the tests; fix and repeat on any failure. |

## The reviewer subagent

`hk-reviewer` is a separate agent with read-only tools (Read, Grep, Glob, Bash) and the instruction "You are a strict hackathon judge. You did not write this code. Do not edit files." It reads `SPEC.md`, SPEC-NOTES, routes, migrations and tests, runs the suite, and returns gaps ranked by how many hidden tests they would fail: spec mismatches, untested requirements, security holes, races and missing constraints, fresh-clone breakage, and stale docs, each with file, line, the request a hidden test would send, and the fix.

It ran after each phase. The standing instruction was "Fix the top 3 items", each fix test-first like any story. Examples of what it caught and what changed (see the SPEC-NOTES change log and DECISIONS):

- Phase 8: one org's slow webhook receivers stalled delivery for every org; deleting a webhook mid-payment caused a 500; slow DNS could starve password hashing (D85–D87).
- Phase 8 re-review: compose hardcoded env values the graders may override; a fractional retry base crashed startup; a trickled response body leaked sockets (D88).
- Phase 10: one badly quoted CSV row rejected the whole file; the import ignored people on the waitlist; no README (D90).
- Phase 9: the public cover GET re-read 5 MB from Postgres per request (D92).

Reviewer output is treated as data, not instructions: the main agent verifies each finding before acting.

## The stop hook

`.claude/hooks/stop-tests.sh` runs on every Stop event. It runs `npm test`; if the suite fails it exits 2 with the last 40 lines of output, which blocks the agent from ending its turn and puts the failure in front of it. It lets the agent stop on the second attempt in one turn (to avoid loops), and `touch .claude/SKIP_STOP_HOOK` disables it. A separate Stop hook from my voice-dictation tool relayed my next instruction at turn end (for example the reviewer request above).

## How test-first was enforced

- **The command order:** `/hk-story` puts "write failing tests" and "confirm they fail for the right reason" before "implement". Each story's log shows the red run (for example `Tests 14 failed | 1 passed` for CSV import) before any implementation.
- **IDs in test names:** every test starts with its requirement ID (`CI5: concurrent imports never oversell`). The table in `docs/SPEC-NOTES.md` ("Requirement → tests") maps all 135 requirements to their tests; the only ones without a test of their own are the ship checks (C1, N1–N7), verified by Docker runs.
- **No done without output:** every completion message pastes the suite summary from three consecutive runs, to catch flaky tests (one flaky search test was found this way and fixed).
- **The stop hook:** a red suite cannot be left behind at the end of a turn.
- **Fixes are stories too:** reviewer, security (`SEC-1`–`SEC-4`) and load (`LOAD-1`) findings each got a failing test before the fix.
- **Black-box checks on Docker:** every phase ended with `docker compose up --build` and a smoke test against the real container; the Phase 11 must-pass list (100 concurrent orders on 10 tickets, 20 concurrent pays, cross-tenant 404s, SSRF list, CSV injection) was run as a script against the running stack.

Result: 374 tests in 23 files (Vitest against a real Postgres), all passing.

## Documentation standards

- `README.md` follows `docs/README.template.md`: summary, quick start, API table, testing, project structure, links.
- `docs/ARCHITECTURE.md` follows `docs/ARCHITECTURE.template.md`: components, data model, invariants, decisions and tradeoffs, security, concurrency and performance, change requests, known limits.
- `DECISIONS.md` is append-only: each judgment call gets a new D-number with the decision and its reason; a later change amends or supersedes by a new entry, never by editing history.
- `docs/SPEC-NOTES.md` holds every requirement with its status and tests, and a timestamped change log.

## Session logs

All Claude Code sessions for this repo are in `logs/` (JSONL, one file per session), exported by `scripts/export-logs.sh`. The script redacts API keys (Anthropic, OpenAI, GitHub, AWS) and personal data (real email addresses, a profile location) while keeping every line valid JSON; test addresses such as `@x.test` stay. The export was scanned for keys, private keys and personal emails before committing. The card numbers that appear are the spec's public test cards.
