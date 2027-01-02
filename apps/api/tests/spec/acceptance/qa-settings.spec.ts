import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { errorResponseSchema } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createTestApp } from "../../support/auth";
import { signIn } from "../../support/collections";
import { loadLiveSessionSeams, type LiveSessionSeams } from "../../support/live-sessions";
import { closedPort } from "../../support/services";

// Acceptance tests for F18 "Q&A", api-settings slice, that need no services:
// PUT /api/sessions/:sessionId/qa goes through the session store, so a
// Postgres outage is a 503 on it, not a 404 or a 500. The behaviour against a
// real database and Valkey is in qa-settings.live.spec.ts.

/** The error handler's sentence for an unavailable dependency. */
const SERVICE_UNAVAILABLE = "Service temporarily unavailable. Try again shortly.";

let seams: LiveSessionSeams;
let postgres: Postgres;

beforeAll(async () => {
	seams = await loadLiveSessionSeams();
	postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
});

afterAll(async () => {
	await postgres?.close();
});

function appOverUnreachablePostgres() {
	const sessions = seams.createLiveSessionStore(postgres.db);
	return createTestApp({
		routers: [{ path: "/api/sessions", router: seams.createSessionsRouter({ sessions, events: { sessionChanged: () => undefined } }) }],
	});
}

describe("PUT /api/sessions/:sessionId/qa over an unreachable Postgres", () => {
	it("answers 503 { error } to a well-formed change, switching on or off", async () => {
		const { app, oidc } = appOverUnreachablePostgres();
		const ada = await signIn(app, oidc, "Ada");

		for (const body of [
			{ enabled: true, perMinute: 5 },
			{ enabled: false, perMinute: 30 },
		]) {
			const res = await request(app).put(`/api/sessions/${randomUUID()}/qa`).set("Cookie", ada.cookie).send(body);
			expect(res.status, res.text).toBe(503);
			expect(errorResponseSchema.strict().safeParse(res.body).success, res.text).toBe(true);
			expect(res.body.error).toBe(SERVICE_UNAVAILABLE);
		}
	});
});
