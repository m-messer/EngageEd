import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { QaQuestion } from "@engageed/shared";
import { createSessionsRouter, SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { DependencyUnavailableError } from "../../../src/services/errors";
import type { LiveSessionStore } from "../../../src/services/live-sessions";
import type { QaStore } from "../../../src/services/qa";
import type { ResponseStore } from "../../../src/services/responses";
import type { ResultsQueue } from "../../../src/services/results-queue";
import { createTestApp } from "../../support/auth";
import { signIn } from "../../support/collections";

// What the acceptance tests do not show about GET /api/sessions/:sessionId/qa
// (F18) without a database: whom it asks the store for, and an outage. The
// behaviour against Postgres is in tests/spec/acceptance/qa-ask.live.spec.ts.

const sessionId = randomUUID();
const listed: QaQuestion[] = [{ id: randomUUID(), text: "Why?", askedAt: "2027-01-01T10:00:00.000Z", questionId: null }];

async function app(forSession: QaStore["forSession"]) {
	const qa = { forSession } as QaStore;
	const test = createTestApp({
		routers: [
			{
				path: "/api/sessions",
				router: createSessionsRouter({
					sessions: {} as LiveSessionStore,
					events: { sessionChanged: () => undefined },
					responses: {} as ResponseStore,
					resultsQueue: {} as ResultsQueue,
					qa,
				}),
			},
		],
	});
	const ada = await signIn(test.app, test.oidc, "Ada");
	return { test: test.app, ada };
}

describe("GET /api/sessions/:sessionId/qa", () => {
	it("asks the store for the signed-in instructor's session, by its id in lower case", async () => {
		const asked: [string, string][] = [];
		const { test, ada } = await app(async (ownerId, id) => {
			asked.push([ownerId, id]);
			return listed;
		});

		const res = await request(test).get(`/api/sessions/${sessionId.toUpperCase()}/qa`).set("Cookie", ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(res.body).toEqual({ questions: listed });
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(asked).toEqual([[ada.id, sessionId]]);
	});

	it("answers the missing-session 404 when the store finds no session of theirs", async () => {
		const { test, ada } = await app(async () => undefined);

		const res = await request(test).get(`/api/sessions/${sessionId}/qa`).set("Cookie", ada.cookie);

		expect(res.status).toBe(404);
		expect(res.body).toEqual({ error: SESSION_NOT_FOUND });
	});

	it("answers 503 to an outage", async () => {
		const { test, ada } = await app(async () => {
			throw new DependencyUnavailableError("postgres");
		});

		expect((await request(test).get(`/api/sessions/${sessionId}/qa`).set("Cookie", ada.cookie)).status).toBe(503);
	});
});
