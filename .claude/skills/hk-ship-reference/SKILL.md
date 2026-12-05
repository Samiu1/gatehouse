---
name: hk-ship-reference
description: Reference patterns for Dockerfile, docker-compose.yml with healthchecks, migrations on start, and Vitest setup for a Node + TypeScript + Fastify + Postgres app. Use when creating the skeleton or fixing docker compose startup problems.
---
# Ship reference

These are patterns to adapt. Write the real files fresh for this app.

## Dockerfile (multi-stage, non-root)
```dockerfile
FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/migrations ./migrations
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
```

## docker-compose.yml
```yaml
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: app
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app -d app"]
      interval: 2s
      timeout: 3s
      retries: 30
  app:
    build: .
    ports:
      - "3000:3000"
    environment:
      DATABASE_URL: postgres://app:app@db:5432/app
      PORT: "3000"
      JWT_SECRET: dev-only-change-me
    depends_on:
      db:
        condition: service_healthy
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://localhost:3000/health || exit 1"]
      interval: 3s
      timeout: 3s
      retries: 30
```

## Startup order inside the app
1. Read env with defaults.
2. Run migrations (retry DB connect up to 30 times, 1 second apart).
3. Start Fastify on `0.0.0.0` (not `localhost`, or the container is unreachable).

## Common failures
- App listens on 127.0.0.1 inside the container: use `0.0.0.0`.
- `npm ci` fails: package-lock.json missing or not committed.
- Migrations folder not copied into the final image.
- Port in the spec differs from 3000: use the spec's port everywhere.
- Tests need a DB: use a separate test database or run tests against compose.

## Vitest + Supertest pattern
- Export a `buildApp()` function that returns the Fastify instance without listening.
- Tests call `buildApp()`, then `app.inject()` or Supertest on `app.server` after `await app.ready()`.
- Reset tables between tests with `TRUNCATE ... RESTART IDENTITY CASCADE`.
