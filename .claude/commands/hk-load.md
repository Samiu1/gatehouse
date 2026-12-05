---
description: Check correctness and speed under concurrent load, then fix races and slow paths.
---
With the stack running via `docker compose up -d --build`:

1. Read paths: `npx autocannon -c 50 -d 15 http://localhost:<port>/<main list route>`. Report p99 latency and non-2xx count.
2. Write paths: run 50 to 100 concurrent requests that compete for the same thing (same resource, same unique value, same counter or stock). Use a small script with `Promise.all` and fetch. Then check the DB state is correct: no duplicates, no negative counts, totals add up.
3. For each problem: write a failing concurrency test (ID `LOAD-<n>`), then fix with a transaction, row lock (`SELECT ... FOR UPDATE`), unique constraint, or atomic `UPDATE ... WHERE`. Add missing indexes. Check the connection pool size.
4. Rerun and report before vs after.
5. Add a "Concurrency and performance" section to `docs/ARCHITECTURE.md`. Commit.
