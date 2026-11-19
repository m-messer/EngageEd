import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { Session } from "@engageed/shared";
import { createCollectionSessionsRouter, createSessionsRouter } from "../../../src/routes/sessions";
import { SessionNotFoundError, type LiveSessionStore } from "../../../src/services/live-sessions";
import { createTestApp } from "../../support/auth";
import { signIn } from "../../support/collections";

// What the acceptance tests do not show about the session routes. The
// behaviour against Postgres is in tests/spec/acceptance/live-sessions*.spec.ts.

const session: Session = {
	id: randomUUID(),
	collectionId: randomUUID(),
	collectionTitle: "Week 6",
	joinCode: "ABCDEF",
	status: "live",
	currentQuestionId: null,
	startedAt: "2026-11-17T20:00:00.000Z",
	endedAt: null,
	updatedAt: "2026-11-17T20:00:00.000Z",
};

/** Answers `session` for the one known id and not found for any other. */
const store: LiveSessionStore = {
	start: async () => ({ session, created: true }),
	get: async (_ownerId, sessionId) => (sessionId === session.id ? session : undefined),
	setCurrentQuestion: async (_ownerId, sessionId) => {
		if (sessionId !== session.id) throw new SessionNotFoundError();
		return session;
	},
	end: async (_ownerId, sessionId) => {
		if (sessionId !== session.id) throw new SessionNotFoundError();
		return session;
	},
	state: async () => undefined,
};

describe("session routes", () => {
	it("answer every request, success or failure, with Cache-Control: no-store", async () => {
		const test = createTestApp({
			routers: [
				{ path: "/api/collections/:collectionId/sessions", router: createCollectionSessionsRouter({ sessions: store }) },
				{ path: "/api/sessions", router: createSessionsRouter({ sessions: store, events: { sessionChanged: () => undefined } }) },
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");
		const missing = randomUUID();

		for (const [label, send] of [
			["start", () => request(test.app).post(`/api/collections/${session.collectionId}/sessions`).send({})],
			["get", () => request(test.app).get(`/api/sessions/${session.id}`)],
			["get missing", () => request(test.app).get(`/api/sessions/${missing}`)],
			["open", () => request(test.app).put(`/api/sessions/${session.id}/current-question`).send({ questionId: null })],
			["open missing", () => request(test.app).put(`/api/sessions/${missing}/current-question`).send({ questionId: null })],
			["end", () => request(test.app).post(`/api/sessions/${session.id}/end`).send({})],
			["end missing", () => request(test.app).post(`/api/sessions/${missing}/end`).send({})],
		] as const) {
			const res = await send().set("Cookie", ada.cookie);
			expect(res.status, label).toBeLessThan(500);
			expect(res.headers["cache-control"], label).toBe("no-store");
		}
	});
});
