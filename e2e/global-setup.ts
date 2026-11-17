import { BASE_URL, IDP_REALM, IDP_URL } from "./env.js";

const TIMEOUT_MS = Number(process.env.E2E_STACK_TIMEOUT_MS ?? 180_000);
const INTERVAL_MS = 2_000;

/** Resolves once `url` answers with a status `ready` accepts, or throws after the deadline. */
async function waitFor(name: string, url: string, deadline: number, ready: (status: number) => boolean): Promise<void> {
	let lastProblem = "no answer yet";
	while (Date.now() < deadline) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(INTERVAL_MS) });
			if (ready(response.status)) {
				return;
			}
			lastProblem = `HTTP ${response.status}`;
		} catch (error) {
			lastProblem = error instanceof Error ? error.message : String(error);
		}
		await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
	}
	throw new Error(
		`${name} at ${url} did not answer within ${TIMEOUT_MS / 1000}s (${lastProblem}). ` +
			"Start the stack first: docker compose -f deploy/compose/docker-compose.yml --profile dev-idp up --build -d",
	);
}

const ok = (status: number) => status >= 200 && status < 300;

/**
 * Waits for the web app, the API behind it and the identity provider, so a
 * run that starts right after `docker compose up` does not fail on a stack
 * that is still booting.
 */
export default async function globalSetup(): Promise<void> {
	const deadline = Date.now() + TIMEOUT_MS;
	await waitFor("The web app", BASE_URL, deadline, ok);
	// Signed out, this is 401 once the API is up; Caddy answers 502 while it cannot reach it.
	await waitFor("The API", new URL("/api/auth/me", BASE_URL).toString(), deadline, (status) => status === 401);
	await waitFor("The identity provider", `${IDP_URL}/realms/${IDP_REALM}/.well-known/openid-configuration`, deadline, ok);
}
