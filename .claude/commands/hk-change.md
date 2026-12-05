---
description: Absorb a mid-event change request without breaking what works.
---
New requirement(s) from the organizers:

$ARGUMENTS

1. Add them to `docs/SPEC-NOTES.md` as new IDs (continue the numbering). Add a Change log entry with the time and what changed. If a change modifies an existing requirement, mark the old one "Changed by R<n>" instead of deleting it.
2. List every existing file, route, table and test affected. Say which existing tests must change and why. Existing behavior that the change does not touch must keep passing.
3. If the data model changes, write a new migration. Never edit an old migration. Existing rows must survive (defaults or backfill).
4. Build each new ID with the `/hk-story` steps, test first.
5. Run the full suite. Paste the summary line.
6. Update README and ARCHITECTURE (add a "Change requests" section that explains how the design absorbed it).
7. Commit and push.
