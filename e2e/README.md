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

## Settings

| Variable | Default | |
| --- | --- | --- |
| `E2E_BASE_URL` | `http://localhost:8080` | The web app. Use `localhost`, not `127.0.0.1`: the dev realm's redirect URI and the session cookie are both for `localhost`. Set it to match `WEB_PORT` if you changed that. |
| `E2E_IDP_URL` | `http://localhost:8180` | The identity provider, for the readiness check. |
| `E2E_IDP_REALM` | `engageed` | Its realm. |
| `E2E_ALICE_USERNAME`, `E2E_ALICE_PASSWORD`, `E2E_ALICE_DISPLAY_NAME` (and `E2E_BOB_*`) | the dev realm's users | The two instructors. The defaults are published in `deploy/compose/keycloak/realm.json` and are not secrets. |

## How it fits together

- `auth.setup.ts` runs first, as the `setup` project. It signs alice and bob in once each through the real single sign-on round trip (`support/signIn.ts` fills in Keycloak's form) and saves each session in `.auth/`, which is git-ignored.
- `fixtures.ts` extends Playwright's `test` with `alice` and `bob`. Each is a browser context of its own built from the saved session, with `createCollection`, `createQuestion` and `startSession` helpers that seed data through the API. Every collection a test creates is deleted afterwards, after ending its live session if it has one. For one created through the UI, call `deleteAfterTest(id)`. Tests share one database, so use `uniqueTitle(testInfo)` and assert only on your own rows.
- `expectAccessible(page)` runs axe with the WCAG 2.2 AA rules and fails on any violation. Call it once a page or dialog has settled.
- Find elements by role and accessible name (`getByRole`, `getByLabel`), never by CSS class or test id. A control a test cannot find by name is usually a control a screen reader cannot name.
- A test with two people in it, such as a second instructor now or a student later, uses a second context, never a second tab in the same one.
