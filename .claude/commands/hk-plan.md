---
description: Turn the spec into numbered requirements, a short architecture, and a build order. Time box 30 minutes.
---
The spec is in `SPEC.md` (or pasted below). $ARGUMENTS

Do this, in order. Do not write app code yet.

1. Read the spec twice. Then write `docs/SPEC-NOTES.md` using the template in `docs/SPEC-NOTES.template.md`:
   - Split every requirement into atomic items R1, R2, ... One testable behavior per item.
   - For each, list the exact route, method, request fields, response fields, status codes, and error cases.
   - Pull out implied requirements too: validation, 404s, auth, ordering, pagination, uniqueness.
   - Add an Assumptions section for anything unclear. Pick the standard REST behavior.
   - Add a "Likely change requests" section: 3 to 5 changes the organizers might add (auth, roles, new field plus migration, pagination, concurrency, rate limit). Note how the design keeps each one cheap.
2. Write `docs/ARCHITECTURE.md` from `docs/ARCHITECTURE.template.md`. One page max: stack, components, data model (tables, keys, constraints, indexes), API table, security approach, concurrency approach.
3. Write the build order: skeleton first (compose, db, health route, test setup), then requirements by dependency, riskiest first.
4. Show me a 10-line summary and stop. Wait for my "go" before writing code.
