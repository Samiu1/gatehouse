---
description: Final documentation pass and log export.
---
1. README.md must have: one-paragraph summary, `docker compose up` quick start with the URL, how to run tests, full API table (method, path, auth, request, responses), project structure, link to docs.
2. docs/ARCHITECTURE.md must have: component diagram (Mermaid), data model with constraints and indexes, key decisions and tradeoffs, Security, Concurrency and performance, Change requests, known limits.
3. docs/SPEC-NOTES.md: every requirement has a status and its test names. Assumptions and change log are complete.
4. docs/HARNESS.md: explain the harness (CLAUDE.md rules, each slash command, reviewer subagent, stop hook, how test-first was enforced). Judges score this.
5. Run `bash scripts/export-logs.sh`. Confirm `logs/` has files and no secrets.
6. Commit and push.
