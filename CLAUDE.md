# EngageEd

Open-source (AGPL-3.0-or-later) live classroom engagement tool. Instructors author question collections and run live sessions; students join by link or QR code with a display name only and answer on their phones.

## Stack

TypeScript end to end. The reasons are in `docs/adr/`.

- **web**: Vue 3 (`<script setup lang="ts">`) + Vuetify, Vite, file-based routing (`unplugin-vue-router`), axios.
- **api**: Express 5 + Socket.IO (Redis adapter), zod validation, Drizzle ORM on Postgres 16.
- **worker**: BullMQ consumers on Valkey (Redis-compatible).
- **shared**: zod schemas and types for questions, responses and socket events.
- Tests: Vitest everywhere, supertest for the API, Vue Test Utils for components, Playwright for end-to-end.

## Layout

npm workspaces. Paths marked *planned* do not exist yet.

```
apps/web/          Vue app
apps/api/          Express + Socket.IO
apps/worker/       BullMQ consumers (planned)
packages/shared/   zod schemas, types, question-type registry (@engageed/shared)
deploy/compose/    docker-compose.yml: dev stack and single-box install (planned)
docs/adr/          decision records
e2e/               Playwright tests (planned)
```

## Commands

Run from the repo root.

- `npm ci` — install every workspace
- `npm test` — build `@engageed/shared`, then run Vitest in every workspace
- `npm run type-check` — build `@engageed/shared`, then type-check every workspace
- `npm run build` — build every workspace
- `npm run <script> -w @engageed/api` (or `@engageed/web`, `@engageed/shared`) — one workspace
- `docker build -f apps/api/Containerfile .` — images build from the repo root

The apps import `@engageed/shared` from its `dist/`, so rebuild it (`npm run build:shared`) after changing a schema. `npm run lint -w @engageed/web` runs `eslint --fix` and the existing code is not lint-clean, so it rewrites most files. Do not run it as part of a feature.

## Conventions

- The zod schemas in `packages/shared` are the API contract. Change the schema first, then the handler and the form. Never redeclare a request or response type in an app.
- Route handlers validate, authorise and delegate. Business logic and database access live in service modules that tests can call directly.
- Every route that touches instructor data checks ownership. A test must prove instructor A cannot read or change instructor B's data.
- Students never sign in. They hold a signed anonymous participant token scoped to one session.
- Question types are a discriminated union on `type`. Adding a type must not require edits outside its own schema, editor component and response handler.
- Student-facing views are phone-first (360px wide) and must meet WCAG 2.2 AA: labelled controls, keyboard operable, visible focus, no information by colour alone.
- Errors go to the client as JSON `{ error: string }` with a proper status code. Never return 200 with an error body.
- No secrets in the repo. Configuration comes from environment variables, with defaults that work under the compose stack.
- Match the formatting of the file you are editing. Tests live in `tests/spec/` mirroring `src/`.
- Add dependencies with `npm install <pkg> -w <workspace>` so the single root `package-lock.json` stays in step.
- One feature per branch (`feat/<slug>`), merged by pull request. Do not commit to `main`.

## Sub-agents

`.claude/agents/` defines `api-implementer`, `web-implementer`, `test-writer` and `reviewer`. Each feature goes: acceptance criteria and shared contract → implementers (in parallel when both sides change) → test-writer → reviewer → fixes → pull request.
