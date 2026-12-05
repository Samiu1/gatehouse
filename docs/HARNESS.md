# Harness

This repo was built with a Claude Code harness designed in advance. The app code was written during the event. This file explains how the harness works.

## How the parts connect

```mermaid
flowchart LR
  You([Me]) -->|types /hk-* commands| CC[Claude Code agent]
  Rules["CLAUDE.md<br/>7 standing rules"] -->|loaded every session| CC
  CC --> Cmds["Slash commands<br/>hk-plan, hk-story, hk-change,<br/>hk-security, hk-load, hk-docs, hk-ship"]
  CC -->|asks for review| Rev["hk-reviewer subagent<br/>read-only judge"]
  CC -->|reads for Docker setup| Skill["hk-ship-reference skill"]
  CC -->|tries to end turn| Hook["Stop hook<br/>stop-tests.sh runs tests"]
  Hook -->|tests fail: blocked| CC
  CC -->|writes| Repo[("Repo: code, tests,<br/>SPEC-NOTES, ARCHITECTURE")]
  Repo --> Logs["export-logs.sh<br/>session logs to logs/"]
  Repo -->|git push| GH[("Public GitHub repo")]
```

## Event-day flow

```mermaid
flowchart TD
  Spec[Spec drops] --> Plan["/hk-plan<br/>requirements R1..Rn, architecture"]
  Plan --> Review{I review SPEC-NOTES}
  Review -->|fix| Plan
  Review -->|go| Skel["/hk-story skeleton<br/>compose, DB, health, tests"]
  Skel --> Story["/hk-story Rn<br/>failing tests first, then code"]
  Story --> Pass{Tests pass?}
  Pass -->|no, stop hook blocks| Story
  Pass -->|yes, commit| More{More requirements?}
  More -->|yes| Story
  More -->|every 3 to 4 stories| Rev[hk-reviewer] --> Story
  CR[Change request drops] --> Change["/hk-change<br/>new IDs, new migration"] --> Story
  More -->|no| Sec["/hk-security"] --> Load["/hk-load"] --> Docs["/hk-docs"] --> Ship["/hk-ship<br/>fresh clone + compose up"]
  Ship --> Ok{PASS?}
  Ok -->|no| Story
  Ok -->|yes| Done[Push and stop]
```

## Rules the agent follows (CLAUDE.md)

1. The spec is a contract: exact paths, fields, status codes, error shapes.
2. Test first. No "done" without test output.
3. Default stack: Node 20, TypeScript, Fastify, Postgres, Vitest, unless the spec names one.
4. Security baseline: validation, parameterized queries, auth and ownership checks, no leaks.
5. Correctness under load: transactions, row locks, DB constraints, indexes.
6. One requirement per commit, pushed hourly.
7. Docs updated as requirements land.

## Enforcement

- **Stop hook:** runs the test suite whenever the agent tries to end a turn and blocks it if tests fail.
- **hk-reviewer:** an independent, read-only subagent that compares the spec to the code and lists gaps.
- **hk-ship:** proves the committed code starts with `docker compose up` from a fresh clone.

## Documentation standards

- `README.md` follows a fixed template (`docs/README.template.md`), modeled on the Best-README-Template structure: about, quick start, usage, API reference, testing, architecture, security, performance, how it was built, known limits.
- Decisions are recorded as ADRs in `docs/adr/`, in Michael Nygard's format: context, options, decision, consequences. Each links to the requirement IDs it serves.

## Session logs

All Claude Code sessions are in `logs/`, exported by `scripts/export-logs.sh` with API keys redacted.
