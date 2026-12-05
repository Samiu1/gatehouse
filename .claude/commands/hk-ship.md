---
description: Prove the committed repo starts with docker compose up from a fresh clone and passes tests.
---
1. Make sure all work is committed. Run `git status`. Commit anything pending.
2. Stop the dev stack: `docker compose down -v` in the project folder.
3. Fresh clone of the committed state:
   `rm -rf /tmp/shipcheck && git clone . /tmp/shipcheck && cd /tmp/shipcheck`
4. Run `docker compose up -d --build`. Wait until `app` is healthy (poll `docker compose ps` up to 90 seconds). If it fails, show `docker compose logs app --tail 80`, fix it in the real project, commit, and start again from step 2.
5. Smoke test against the running container with curl: `/health`, plus one happy-path and one error-path call for each main resource. Check status codes match the spec.
6. Run the test suite in the real project folder and paste the summary line.
7. `docker compose down -v` in /tmp/shipcheck.
8. Report PASS or FAIL with the evidence. Then `git push`.
