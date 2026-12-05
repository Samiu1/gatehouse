<a id="readme-top"></a>

# <App name>

<One sentence: what it does and for whom.>

![Tests](https://img.shields.io/badge/tests-passing-brightgreen) ![Docker](https://img.shields.io/badge/run-docker%20compose%20up-blue) ![Built with Claude Code](https://img.shields.io/badge/built%20with-Claude%20Code-orange)

<details>
<summary>Table of contents</summary>

1. [About the project](#about-the-project)
2. [Quick start](#quick-start)
3. [Usage](#usage)
4. [API reference](#api-reference)
5. [Testing](#testing)
6. [Architecture and decisions](#architecture-and-decisions)
7. [Security](#security)
8. [Performance and concurrency](#performance-and-concurrency)
9. [How this was built](#how-this-was-built)
10. [Known limits and roadmap](#known-limits-and-roadmap)

</details>

## About the project

<2 to 3 sentences: the problem, who uses it, what the spec asked for.>

### Built with
- Node 20, TypeScript, Fastify
- Postgres 16
- Vitest, Supertest
- Docker Compose

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Quick start

### Prerequisites
- Docker with Docker Compose

### Run
```bash
git clone <repo url>
cd <repo>
docker compose up
```
The API is at http://localhost:<port>. Health check: `curl http://localhost:<port>/health`

No `.env` file or other setup is needed. Dev defaults are set in `docker-compose.yml`.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Usage

Example session with curl, covering the main flow end to end:
```bash
# create
curl -s -X POST localhost:<port>/<resource> -H 'Content-Type: application/json' -d '{"name":"Example"}'
# read
curl -s localhost:<port>/<resource>/<id>
```

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## API reference

| Method | Path | Auth | Request body | Success | Errors |
|---|---|---|---|---|---|
| GET | /health | No | | 200 `{status:"ok"}` | |

All errors return `{ "error": "<message>" }`. Full requirement list: [docs/SPEC-NOTES.md](docs/SPEC-NOTES.md).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Testing

```bash
npm install
npm test
```
- Each test is named after the requirement it covers (R1, R2, ...), plus SEC-n for security and LOAD-n for concurrency.
- <N> tests, all passing at submission.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Architecture and decisions

- Overview, data model and diagrams: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Decision records: [docs/adr/](docs/adr/)

| ADR | Decision |
|---|---|
| [0001](docs/adr/0001-stack.md) | <one line> |

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Security

<Bullets: validation, parameterized queries, auth and ownership checks, error handling, secrets. Link SEC tests.>

## Performance and concurrency

<Bullets: transactions or locks used and where, DB constraints, indexes, pool size, load test results before and after.>

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## How this was built

Built during the event with Claude Code and a harness designed in advance.
- Harness explained: [docs/HARNESS.md](docs/HARNESS.md)
- Agent rules: [CLAUDE.md](CLAUDE.md)
- Session logs: [logs/](logs/)

## Known limits and roadmap

- [ ] <What is not done, and what you would do next>

<p align="right">(<a href="#readme-top">back to top</a>)</p>
