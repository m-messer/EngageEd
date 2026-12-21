# EngageEd

Open-source (AGPL-3.0-or-later) live classroom engagement tool. Instructors sign in with their institution's single sign-on, author question collections and run live sessions; students join by link or QR code with a display name only and answer on their phones.

## Stack

TypeScript end to end. The reasons are in `docs/adr/`.

- **web**: Vue 3 (`<script setup lang="ts">`) + Vuetify, Vite, file-based routing (`unplugin-vue-router`), axios.
- **api**: Express 5 + Socket.IO (Redis adapter), zod validation, Drizzle ORM on Postgres 16, openid-client for OpenID Connect sign-in.
- **worker**: BullMQ consumers on Valkey (Redis-compatible). They read Postgres and emit live results to the instructor room through `@socket.io/redis-emitter` (ADR-009). Results are versioned per question, and clients keep the highest version.
- **shared**: zod schemas and types for the API's requests and responses and the socket events. A question, answer, result or feedback travels as an envelope: the fields core owns beside its `type` and the type's own part.
- **plugins**: every question type is a plugin (ADR-015), written against `@engageed/plugin-sdk` and installed by one list, `PLUGINS` in `@engageed/plugins`.
- **db**: the Drizzle schema, which the API and the worker both query through, and the migrations drizzle-kit generates from it. No workspace writes raw SQL.
- Tests: Vitest everywhere, supertest for the API, Vue Test Utils for components, Playwright with axe for end-to-end.

## Layout

npm workspaces.

```
apps/web/          Vue app
apps/api/          Express + Socket.IO; the migration runner (src/db/migrate.ts)
apps/worker/       BullMQ consumers (@engageed/worker)
packages/shared/   zod schemas and types, the question envelopes (src/questions/envelope.ts) (@engageed/shared)
packages/checkers/ checker contract, facade, errors and test fakes (./testing) (@engageed/checkers)
packages/plugin-sdk/ the plugin contract (ADR-015): manifest and FIRST_PARTY_TYPES, plugin parts, registry, host kit, maths kit (./maths) (@engageed/plugin-sdk)
plugins/<id>/      one question type each (@engageed/plugin-<id>): its shared, server, checker and web parts and their tests
packages/plugins/  PLUGINS, the one list of installed plugins, and WEB_PLUGINS (./web), their web parts in the same order (@engageed/plugins)
packages/db/       Drizzle schema and updated_at helpers, src/schema.ts, and its generated migrations in drizzle/ (@engageed/db)
deploy/compose/    docker-compose.yml: dev stack and single-box install; keycloak/realm.json: the dev identity provider's realm
docs/adr/          decision records
e2e/               Playwright end-to-end suite against the running stack (@engageed/e2e); see e2e/README.md
```

## Commands

Run from the repo root.

- `npm ci` — install every workspace
- `npm test` — build the packages (`@engageed/shared`, `@engageed/checkers`, `@engageed/plugin-sdk`, the plugins, `@engageed/plugins`, `@engageed/db`), then run Vitest in every workspace
- `npm run type-check` — build the packages, then type-check every workspace
- `npm run build` — build every workspace
- `npm run <script> -w @engageed/api` (or `@engageed/web`, `@engageed/shared`) — one workspace
- `docker build -f apps/api/Containerfile .` — images build from the repo root (also `apps/web`, `apps/worker`)
- `docker compose -f deploy/compose/docker-compose.yml --profile dev-idp up --build -d` — web (8080), api (3000), worker, Postgres (5432), Valkey (6379), the maths expression checker `checker-maths-expression` (two replicas behind the HAProxy `checker-maths-expression-proxy`, which hands each one call at a time, all on the internal `checkers` network with no published port; its image builds from compareExpressions's repository at a pinned commit; previews (ADR-014) go to a second pool of the same image, `checker-maths-expression-preview` behind `checker-maths-expression-preview-proxy`), the STACK checker `checker-stack` (the STACK API, which the worker and the API call directly) with its Maxima server `checker-stack-maxima` (goemaxima, the same STACK release, pinned by digest; also internal with no published port) and, with the `dev-idp` profile (or `COMPOSE_PROFILES=dev-idp`), a dev Keycloak identity provider `idp` (8180; instructors alice@example.org / alice-dev-only and bob@example.org / bob-dev-only). Without the profile there is nothing to sign in with unless `OIDC_*` points at a real provider; leave it off in production. A one-shot `migrate` service applies the migrations before the API starts. Add `down -v` (with the same `--profile`) to stop it and drop the data
- `npm run db:generate` — write a new migration to `packages/db/drizzle/` after changing `packages/db/src/schema.ts`
- `npm run db:migrate` — apply pending migrations to `DATABASE_URL` (default: the compose Postgres on localhost). The runner is the API's; it applies the folder `@engageed/db` exports as `MIGRATIONS_FOLDER`, which the api image ships
- `npm run test:integration` — the database and probe tests, and the worker's live specs, against live Postgres and Valkey, and the checker plugins' live adapter specs against the maths expression checker and the STACK API, failing instead of skipping when any is unreachable. The checkers publish no port under compose, so for the tests bring them up under a project of their own, with the maths expression proxy on 127.0.0.1:8090, the preview pool's proxy on 127.0.0.1:8092 and the STACK API on 127.0.0.1:8091: `docker compose -p engageed-checkers-test -f deploy/compose/docker-compose.yml -f deploy/compose/checkers-test.yml up -d --build --wait checker-maths-expression checker-maths-expression-proxy checker-maths-expression-preview checker-maths-expression-preview-proxy checker-stack checker-stack-maxima`, and the same with `down` afterwards (`TEST_CHECKER_MATHS_EXPRESSION_URL`, `TEST_CHECKER_MATHS_EXPRESSION_PREVIEW_URL` and `TEST_CHECKER_STACK_URL` point the specs elsewhere)
- `npm run e2e` — build the packages, then run the Playwright suite in Chromium against the stack that is already up (the compose stack with `--profile dev-idp`; it never starts one). The first time, run `npx -w @engageed/e2e playwright install chromium`. `E2E_BASE_URL` (default `http://localhost:8080`; keep `localhost`, and match `WEB_PORT`) and `E2E_IDP_URL` point it elsewhere

Host ports, database credentials and the identity provider are overridable (`WEB_PORT`, `API_PORT`, `POSTGRES_PORT`, `VALKEY_PORT`, `IDP_PORT`, `POSTGRES_PASSWORD`, `OIDC_*`, ...): see `deploy/compose/.env.example`, which also shows how to point sign-in at Entra ID. For two API replicas give a port range: `API_PORT=3000-3001 docker compose -f deploy/compose/docker-compose.yml up -d --scale api=2`.

`npm test` needs no services. The migration test in `apps/api/tests/spec/db/` creates and drops throwaway databases, so it only uses `TEST_DATABASE_URL` when that is set, or else `DATABASE_URL` (then the compose default) when that points at localhost, 127.0.0.1 or ::1; with no such server answering it is skipped. The live probe tests in `apps/api/tests/spec/services/` use the same Postgres and `TEST_REDIS_URL` (default `REDIS_URL`, then the compose default). `npm run test:integration` sets `REQUIRE_TEST_SERVICES=1`, which turns every skip into a failure.

The apps import `@engageed/shared`, `@engageed/checkers`, `@engageed/plugin-sdk`, the plugins, `@engageed/plugins` and `@engageed/db` from their `dist/`, so rebuild them (`npm run build:packages`, which builds shared, then checkers, then plugin-sdk, then every plugin, then the list, then db) after changing a schema, the plugin contract, a plugin or the checker contract. `npm run lint -w @engageed/web` runs `eslint --fix` and the existing code is not lint-clean, so it rewrites most files. Do not run it as part of a feature.

## Conventions

- The zod schemas in `packages/shared` are the API contract. Change the schema first, then the handler and the form. Never redeclare a request or response type in an app.
- Route handlers validate, authorise and delegate. Business logic and database access live in service modules that tests can call directly.
- Every route that touches instructor data checks ownership. A test must prove instructor A cannot read or change instructor B's data.
- Instructors sign in by OpenID Connect single sign-on only (ADR-007): there are no local accounts, passwords or registration. `GET /api/auth/login` starts the authorization code flow with PKCE, `GET /api/auth/callback` finishes it and creates or refreshes the user by (`oidc_issuer`, `oidc_subject`); accounts are never linked by email. Who may sign in is decided at the identity provider.
- Students never sign in (ADR-008). `POST /api/participants` joins a live session by its code with a display name and sets an httpOnly cookie holding an HMAC-signed participant token scoped to that one session. Verifying it always reads the participant row too. The token reaches only `GET /api/participants/me`, `GET /api/participants/me/question`, `PUT /api/participants/me/response`, `POST /api/participants/me/preview` and the socket's `student:watch`, never an instructor route or `session:watch`. Its secret is `PARTICIPANT_TOKEN_SECRET`, shared by every replica; the API refuses the dev default when `COOKIE_SECURE=true`.
- Everything under `/api` is private by default. `createApp` mounts, ahead of every API router, a guard that signs the request in (401) unless it is one of `PUBLIC_API_ROUTES` in `apps/api/src/middleware/auth.ts`, then a JSON Content-Type check for every method but GET/HEAD/OPTIONS (415), then the JSON body parser (400), so a signed-out request to a private route never has its body read. Add a feature's router through `createApp({ routers: [{ path: "/api/<feature>", router }] })`, never with `app.use` ahead of the guard; `tests/spec/app.routes.spec.ts` walks the router stack and fails otherwise. Wrap handlers in `instructorHandler` for a typed `req.instructor` (`id`, `email`, `displayName`) and scope every query by `req.instructor.id`. Making a route public means editing `PUBLIC_API_ROUTES` and the test's allow-list. Matching is exact, so a public route has a fixed path (`POST /api/participants`, not `/api/join/:code`). The participant routes are public to the guard and verify the participant token themselves.
- Rows inside a collection (questions, sessions) are authorised in the write statement itself: put `ownedCollection(ownerId, collectionIdOrColumn)` from `apps/api/src/services/collections.ts` in the `WHERE` and tie the child row to the URL's collection. Never check ownership first and then write by the child's id. `assertCollectionFound` only turns an empty read into a 404. Every update of a row with `updated_at` uses `touchUpdatedAt(table)` from `@engageed/db`, including bumping a collection when its questions change.
- That Content-Type check and `SameSite=Lax` are the CSRF defence, so never enable CORS. The web app must send a JSON body, even `{}`, on POST, PUT, PATCH and DELETE.
- Sessions are opaque ids in Valkey (only their SHA-256 is stored), with a sliding idle TTL under an absolute cap; there is no JWT and no server secret for them.
- Expected failures in a handler: `throw new ApiError(status, message, headers?)`. A Valkey or Postgres outage in a service: throw `DependencyUnavailableError` (503; `isPostgresUnavailable` classifies driver errors). The error handler logs through `describeErrorForLog`, which never prints queries, parameters or Postgres `detail`; still do not log raw errors yourself.
- The API's port is published on 127.0.0.1 only: with `TRUST_PROXY` set, a direct caller could pick the address the sign-in-start and join rate limits (`GET /api/auth/login`, `POST /api/participants`) count against.
- Instructors and students share the Socket.IO room `session:<id>`, which carries only what students may see (`session:state`). Instructor-only events (tallies, who answered, moderation) go to the instructor room `session:<id>:instructor` through `realtime.toInstructors`, or from the worker through `@socket.io/redis-emitter` (ADR-009); only `session:watch` joins it, after its ownership check, and a participant token never does.
- Valkey connections that serve requests use `createRequestRedisConnection` (bounded command timeout), not the queue-forever default.
- Questions are versioned (ADR-010). `questions` is the editable head; a session shows the immutable version it pinned in `session_questions`, and answers, results and the worker read that version, never the head. Never update a `question_versions` row. A question is locked only while it is on screen in a live session (`inUse`); having responses does not lock it. Deleting a question a session has pinned hides it (`deleted_at`) and keeps its history, so every read of a collection's questions skips hidden ones.
- A question on screen is open or closed (ADR-011). Closing keeps it on students' screens and refuses answers; the instructor reveals or hides its answer. Correctness reaches a student only through `GET /api/participants/me/question`, computed from the pinned version by the type's feedbacker, never through `session:state` or any room.
- Question types are plugins (ADR-015). Each is a workspace `plugins/<id>` with up to four parts, pure functions over data with no database, Valkey, request or configuration access: shared (`src/index.ts`: its zod schemas for its own part of each envelope, its summariser and feedbacker, its content version and upgrades), server (`src/server.ts`: stored and student content, answer validation), checker, for a type a checker judges (its adapter, `referencesToCheck` and `toCheckRequest`, and its `CHECKER_<envName>_*` options, ADR-012), and web (`src/web.ts`: label, drafts and `load()`, which fetches its editor, summary, answer, feedback and results components). Its tests live with it. A plugin's components import nothing of the app's: they reach `RichText`, `MathsLatex`, `MathInput` and the rest through the host kit the app provides as `HOST_KIT`. Adding a bundled type is its workspace and one line in `PLUGINS` in `packages/plugins/src/index.ts`, with its web part at the same place in `WEB_PLUGINS` (`@engageed/plugins/web`). The API and the worker build their registry from `PLUGINS` with `createQuestionRegistry` before they open any connection, so a malformed plugin stops boot with its name, and the web app builds its own from `WEB_PLUGINS`; everything else asks the registry, and routes validate the envelopes, then hand the type's part to it. A question whose type no installed plugin provides is unavailable (a 409 or a sentence of our own), never a 500. A plugin's type is its id, except the three short types `FIRST_PARTY_TYPES` in `packages/plugin-sdk/src/manifest.ts` keeps for questions stored before plugins existed. Core never names a type: `packages/plugins/tests/spec/type-names.spec.ts` fails on any spelling of a first-party type in `packages/{shared,checkers,plugin-sdk,db}/src` or `apps/*/src`, comments included. The SDK (`.`, `./server`, `./web` and the maths kit `./maths`) is meant to be the only package a plugin imports; the first-party plugins still take a few helpers from `@engageed/shared` and `@engageed/checkers`, so do not add more.
- Question text (prompts, MCQ options) is Markdown with KaTeX maths and Shiki code (ADR-005), rendered only by `RichText` in `apps/web/src/components/RichText.vue`. Options render inline. Raw HTML stays text. Anything a student types, such as a display name, is plain text and never goes through `RichText`. Maths typed with the maths input (students' answers, accepted and teacher answers) is LaTeX, never Markdown, and renders only through `MathsLatex` in `apps/web/src/components/MathsLatex.vue`. These two are the only components allowed `v-html`.
- Checkers (ADR-012) are called only through `CheckerFacade` from `@engageed/checkers`, which owns the time limit and the error mapping, by the worker's evaluate job, the API's authoring validation and the student's parse preview (`POST /api/participants/me/preview`, through a facade of its own over a separate compareExpressions pool, ADR-014). Never call one on the request path of the answer write, the results route or `/me/question`: those read stored evaluations (ADR-013). The preview never judges an answer, and an unreadable one is refused only in the browser. Checker backends are internal containers with no published ports, database access or secrets.
- Student-facing views are phone-first (360px wide) and must meet WCAG 2.2 AA: labelled controls, keyboard operable, visible focus, no information by colour alone.
- Style the web app with Vuetify components and utility classes first. A rule shared by more than one component goes in `apps/web/src/styles/main.scss`; a scoped `<style>` is only for what neither covers, with a comment saying why. The theme follows the device (`defaultTheme: "system"`), and both themes are tested for AA contrast in `apps/web/tests/spec/plugins/vuetify.spec.ts` and by `e2e/specs/theme.spec.ts`.
- Errors go to the client as JSON `{ error: string }` with a proper status code. Never return 200 with an error body. The one exception is the sign-in navigation: `GET /api/auth/login` and `GET /api/auth/callback` are browser page loads, so they fail by redirecting to `/?signInError=<code>` (codes and messages in `signInErrorSchema` / `SIGN_IN_ERROR_MESSAGES`), never with a JSON body and never with the identity provider's error text. Too many sign-in starts redirect to `/?signInError=rate_limited` with `Retry-After`; failures after the callback has matched its sign-in also carry `&returnTo=<path>`.
- No secrets in the repo. Configuration comes from environment variables, with defaults that work under the compose stack.
- Match the formatting of the file you are editing. Tests live in `tests/spec/` mirroring `src/`.
- Migrations are generated by drizzle-kit from the schema, never written or edited by hand, and an applied migration is never changed. A new workspace under `packages/` or `apps/` must be added to the `package.json` COPY lines of every Containerfile; plugins are copied by the `plugins/*` glob.
- Each app reads `process.env` once, in its `src/config.ts`. Outside a container, `loadConfig()` also reads the repository root's `.env` (git-ignored) beneath the real environment, so a variable set in the shell wins; `deploy/compose/.env` is compose's own and separate. Services are created in `src/index.ts` and passed in; `app.ts` exports a `createApp` factory and opens no connections on import.
- Add dependencies with `npm install <pkg> -w <workspace>` so the single root `package-lock.json` stays in step.
- Each feature lands as a stack of small pull requests, one slice per branch (see "Stacked pull requests"). Do not commit to `main`.

## Test-driven development

All work is test-first.

- A feature's acceptance tests are written from its acceptance criteria and shared contract before any implementation. They must run red: each test fails because the behaviour is missing (a 404, an absent control), not because of a typo or a broken import. They are committed on their own, ahead of the implementation.
- When a feature changes what someone does in the browser, its acceptance tests include a Playwright spec in `e2e/specs/` that walks the flow and calls `expectAccessible` on each page it reaches. A flow with an instructor and a student uses a second browser context.
- Implementation goes red, green, refactor. Write one failing unit or component test and watch it fail. Write the least code that makes it pass, then tidy up with the suite green. No production code without a failing test that needs it.
- A bug fix, including a review finding, starts with a test that reproduces the bug and fails.
- Never edit an acceptance test to make it pass. If one is wrong, say why, and change it in its own commit.

## Sub-agents

`.claude/agents/` defines `api-implementer`, `web-implementer`, `test-writer` and `reviewer`. Each feature goes in this order:

1. Acceptance criteria, the shared contract and the plan of slices, committed on the bottom branch of the stack.
2. For each slice, `test-writer` writes that slice's failing acceptance tests, committed, then its implementer makes them pass test-first. API and web slices can run in parallel, each in its own worktree.
3. `reviewer` once, on the top slice, over the whole stack against `main`. Not on each slice.
4. Fixes, each starting from a failing test, on the slice that introduced the problem (not on the top slice unless it introduced it), then merged up the stack.
5. One pull request per slice.

Every agent runs on Opus, as its frontmatter says. A feature's plan may move `test-writer`, `api-implementer` and `web-implementer` to Sonnet by passing the model on each agent call, leaving the frontmatter alone, when the contract is settled and the feature neither changes how sign-in, participant tokens or ownership checks work (a new route may reuse them) nor changes code where concurrent writes race. The contract and the plan of slices (step 1) and the `reviewer` pass (step 3) stay on Opus. A slice whose Sonnet implementer stalls, or whose tests it cannot get green, is redone on Opus.

## Stacked pull requests

Review goes in small pieces, so a feature is split into stacked slices rather than one large pull request.

- Size a slice so it can be reviewed in one sitting: aim for under about 400 changed lines, not counting generated migrations or `package-lock.json`. A typical stack is the contract (schemas in `packages/shared` and the acceptance criteria), then the API, then the web app with the Playwright spec. When a slice runs over, split it by behaviour (create and list, then update and delete), not by file type.
- Name the branches `feat/<slug>-<slice>`, for example `feat/student-join-contract`, `feat/student-join-api` and `feat/student-join-web`. Not `feat/<slug>/<slice>`: git cannot hold both `feat/x` and `feat/x/y`.
- Each branch starts from the one below it, and its pull request targets that branch; only the bottom one targets `main`. The description links the pull requests below and above, and says what this slice leaves to later ones.
- Every pull request is green on its own. A slice's failing acceptance tests are committed first and the implementation that passes them follows in the same pull request. Never open one that leaves tests red for a later slice to fix.
- After a lower slice changes, merge it into each branch above it. Do not rebase a pushed branch.
- Merge from the bottom up with "Create a merge commit". If a base was merged under different hashes (rebase or squash), move the next branch with `git rebase --onto origin/main <old base>` and push with `--force-with-lease`.
