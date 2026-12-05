---
description: Attack the app like the judges will, then fix what breaks.
---
Act as an attacker. For each route in the API table, try:

- Missing, extra, wrong-type, huge (1 MB) and empty fields
- SQL injection strings in every string field and query param
- XSS payloads in fields that the UI renders (check the UI escapes output)
- Unknown and malformed IDs (`abc`, `-1`, `99999999`, UUID of another user's object)
- No auth, bad token, expired token, another user's token (IDOR)
- Path traversal in any file or name param
- Mass assignment: sending `id`, `role`, `isAdmin`, `ownerId`, `createdAt` in bodies
- Error messages: do any leak stack traces, SQL or internals?
- Secrets: grep the repo for keys, passwords, tokens

For each finding: write a failing test first (ID `SEC-<n>`), fix, rerun the suite. Add a "Security" section to `docs/ARCHITECTURE.md` listing what is covered. Commit.
