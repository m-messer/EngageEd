# End-to-end tests

Playwright tests that drive EngageEd in a real browser against a running stack: the web app, the API, Postgres, Valkey and an OpenID Connect identity provider. The suite never starts the stack itself.

## Running

From the repository root:

```sh
docker compose -f deploy/compose/docker-compose.yml --profile dev-idp up --build -d
npx -w @engageed/e2e playwright install chromium  # once, or after upgrading Playwright
npm run e2e
```

`npm run e2e` builds `@engageed/shared` and runs every spec in Chromium. Global setup waits up to three minutes (`E2E_STACK_TIMEOUT_MS`) for the web app, the API and the identity provider to answer, so it can run straight after `docker compose up`.

To pick specs or watch them run, call Playwright from `e2e/`:

```sh
cd e2e
npx playwright test specs/collections.spec.ts   # one file
npx playwright test --headed                    # watch the browser
npx playwright test --ui                        # step through, with time travel
npx playwright show-report                      # the last HTML report
```

## Test content for trying the app by hand

`npm run seed -w @engageed/e2e` puts three collections into alice's account on the running stack, so a rebuilt dev or homelab stack has something to run without authoring it again. They are:

- "[Template] Every question type": one question of each bundled type, a poll and a Q&A slot among them.
- "[Template] Rich text": Markdown, KaTeX, code and a table in prompts and options, plus raw HTML that stays text.
- "[Template] Lecture: introduction to probability": eight questions of mixed types for a demo session, with a Q&A slot halfway through.

The content lives in `seed/template.ts`. It signs in as the suite does and reads the same variables (below), and the API checks every question as it saves it, including each maths answer with the checkers. A collection whose title is already there is left alone, so the command can be run again safely. `SEED_REPLACE=1` deletes those collections, ending a live session first, and makes them again, so edits to the template reach the stack. The collections list shows only the newest collections, so the command warns when a template title is not among them and the list has more.

```sh
E2E_BASE_URL=https://engageed.example E2E_IDP_URL=https://idp.example npm run seed -w @engageed/e2e
```

## Settings

| Variable | Default | |
| --- | --- | --- |
| `E2E_BASE_URL` | `http://localhost:8080` | The web app. Use `localhost`, not `127.0.0.1`: the dev realm's redirect URI and the session cookie are both for `localhost`. Set it to match `WEB_PORT` if you changed that. |
| `E2E_IDP_URL` | `http://localhost:8180` | The identity provider, for the readiness check. |
| `E2E_IDP_REALM` | `engageed` | Its realm. |
| `E2E_ALICE_USERNAME`, `E2E_ALICE_PASSWORD`, `E2E_ALICE_DISPLAY_NAME` (and `E2E_BOB_*`) | the dev realm's users | The two instructors. The defaults are published in `deploy/compose/keycloak/realm.json` and are not secrets. |
| `E2E_PLUGIN_KEY_FILE` | none | The private key file `engageed-plugin keygen` wrote, which `specs/live-install.spec.ts` signs the sample plugin with. Without it that spec fails, saying what to set. |
| `E2E_PLUGIN_KEY_ID` | `e2e` | The key id it signs as. |
| `E2E_COMPOSE_FILES`, `E2E_COMPOSE_PROJECT` | `deploy/compose/docker-compose.yml`, none | The stack's compose files, separated by commas and relative to the repository's root, and its project name, for the live install spec's `docker compose` commands. |

## How it fits together

- `auth.setup.ts` runs first, as the `setup` project. It signs alice and bob in once each through the real single sign-on round trip (`support/signIn.ts` fills in Keycloak's form) and saves each session in `.auth/`, which is git-ignored.
- `fixtures.ts` extends Playwright's `test` with `alice` and `bob`. Each is a browser context of its own built from the saved session, with `createCollection`, `createQuestion` and `startSession` helpers that seed data through the API. Every collection a test creates is deleted afterwards, after ending its live session if it has one. For one created through the UI, call `deleteAfterTest(id)`. Tests share one database, so use `uniqueTitle(testInfo)` and assert only on your own rows.
- `expectAccessible(page)` runs axe with the WCAG 2.2 AA rules and fails on any violation. Call it once a page or dialog has settled.
- Find elements by role and accessible name (`getByRole`, `getByLabel`), never by CSS class or test id. A control a test cannot find by name is usually a control a screen reader cannot name.
- A test with two people in it, such as a second instructor now or a student later, uses a second context, never a second tab in the same one.

## Installing a plugin while the stack runs

`specs/live-install.spec.ts` (F15) builds the sample plugin in `examples/plugins/rating`, signs it, and installs it with `docker compose exec -T api node dist/plugins.js install -` while an instructor's page and a student's phone are open, then checks that no container restarted and removes the plugin again. It runs in a Playwright project of its own, `live-install`, after every other spec, since an install changes what every open page is offered. It needs `docker` on the machine that runs Playwright, and a stack that starts with nothing installed.

The stack only installs an archive signed by a key in `PLUGIN_TRUSTED_KEYS`, and no private key is ever committed, so make one before the stack starts and trust it for the sample's id:

```sh
npm run build:packages
npx engageed-plugin keygen --out ~/.engageed-e2e-key   # once; keep it out of the repository
export E2E_PLUGIN_KEY_FILE=~/.engageed-e2e-key/engageed-plugin.key E2E_PLUGIN_KEY_ID=e2e
export PLUGIN_TRUSTED_KEYS="$(node e2e/support/pluginKey.ts)"
docker compose -f deploy/compose/docker-compose.yml --profile dev-idp up --build -d
npm run e2e
```

`node e2e/support/pluginKey.ts` prints the entry that trusts the key in `E2E_PLUGIN_KEY_FILE` for `org.example.rating`. CI makes a fresh key in the same way in each run, before it starts the stack.

