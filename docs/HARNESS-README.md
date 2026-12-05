# Hackathon harness: quick start

## Tonight (about 90 minutes total)

### 1. Check tools (15 min)
```bash
docker --version && docker compose version   # Docker Desktop running?
gh auth status                               # logged in to GitHub?
claude --version                             # Claude Code installed?
node --version                               # 20 or newer
docker pull node:20-alpine && docker pull postgres:16-alpine   # saves time and Wi-Fi tomorrow
```

### 2. Practice run (45 min, do not skip)
```bash
mkdir drill && cd drill && git init
cp -R /path/to/harness/. .
chmod +x .claude/hooks/stop-tests.sh scripts/export-logs.sh
```
Save the drill spec below as `SPEC.md`. Start `claude` and run:
1. `/hk-plan` then say "go"
2. `/hk-story skeleton`
3. `/hk-story R1`, `/hk-story R2`
4. At minute 30: `/hk-change` with the change request below
5. `/hk-ship`
6. `bash scripts/export-logs.sh`

What you are checking: the stop hook fires, `docker compose up` works on your machine, logs export. Fix the harness, not the app. Then delete the drill.

### 3. Day-of checklist (10 min)
- Laptop charger, phone hotspot as Wi-Fi backup
- Check your Claude plan limits for a 9-hour day. Know which model you will use and have a fallback.
- Create an empty public GitHub repo name ready: `gh repo create <name> --public`
- Sleep.

## Tomorrow, at kickoff
```bash
mkdir <app> && cd <app> && git init
cp -R /path/to/harness/. .
# paste the spec into SPEC.md
git add -A && git commit -m "Harness setup" 
gh repo create <app> --public --source=. --push
claude
```

## Timeline (10 AM to 7 PM)
| Time | Do this |
|---|---|
| 10:00 | Read the spec yourself twice. Ask organizers about anything unclear. |
| 10:15 | `/hk-plan`. Review SPEC-NOTES carefully. This is where hidden tests are won. |
| 10:45 | `/hk-story skeleton`. Prove `docker compose up` works. Push. |
| 11:15 to 3:00 | `/hk-story R<n>` one at a time. `hk-reviewer` subagent every 3 to 4 stories. Push hourly. |
| Change drops | `/hk-change <paste>`. Extend, do not rewrite. |
| 3:30 | `/hk-security` |
| 4:30 | `/hk-load` |
| 5:30 | `/hk-docs` |
| 6:15 | `hk-reviewer` subagent one last time, fix top items only |
| 6:40 | `/hk-ship`. Push. Stop touching code. |

## Rules for you (not the agent)
- Read every diff the agent claims is done. Spot-check status codes against the spec.
- If the agent loops on the same error for 3 tries, stop it, read the error yourself, give a precise instruction.
- If the stop hook blocks you at a bad moment: `touch .claude/SKIP_STOP_HOOK`, then remove it after.
- Feature freeze at 5:30. Polish beats new features.

---

## Drill spec (save as SPEC.md for tonight)

Build a "Shared Shopping List" REST API.

- `POST /lists` body `{ "name": string, 1-100 chars }` returns 201 `{ id, name, createdAt }`. Invalid body returns 400 `{ "error": string }`.
- `GET /lists/:id` returns 200 `{ id, name, createdAt, items: [...] }` or 404.
- `POST /lists/:id/items` body `{ "name": string, "quantity": integer >= 1 }` returns 201 item `{ id, name, quantity, bought: false }`.
- `PATCH /lists/:id/items/:itemId` body may contain `quantity` and/or `bought`. Returns 200 updated item.
- `DELETE /lists/:id/items/:itemId` returns 204.
- App runs on port 8080 with `docker compose up`.

**Change request (apply at minute 30):** Item names must be unique per list (case-insensitive). A duplicate returns 409 `{ "error": "duplicate_item" }`. Adding the same item from 20 concurrent requests must create exactly one item.
