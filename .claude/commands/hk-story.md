---
description: Build one requirement test-first. Usage: /hk-story R3 (or "skeleton")
---
Requirement: $ARGUMENTS

1. Re-read that requirement in `docs/SPEC-NOTES.md` and the matching part of the original spec. Quote the exact spec lines you are implementing.
2. Write failing tests first. Name each test with the ID. Include happy path and every error case the spec states or implies.
3. Run the tests. Confirm they fail for the right reason.
4. Implement the smallest code that passes. Follow CLAUDE.md security and concurrency rules.
5. Run the full test suite. Paste the summary line.
6. Update `docs/SPEC-NOTES.md` status to Done and the API table in README if a route changed.
7. Commit: `R<n>: <short description>`.

If the requirement is "skeleton": create package setup, Fastify app with `GET /health`, DB connection and migrations, Vitest setup, Dockerfile, `docker-compose.yml` with healthchecks (see the `hk-ship-reference` skill), and one passing test. Then run `/hk-ship` steps 1 to 4 to prove `docker compose up` works from a clean state.
