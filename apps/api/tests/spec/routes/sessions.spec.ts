import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { type Answer, type Question, type Session, sessionPinsResponseSchema } from "@engageed/shared";
import { createCollectionSessionsRouter, createSessionsRouter } from "../../../src/routes/sessions";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { SessionNotFoundError, type LiveSessionStore } from "../../../src/services/live-sessions";
import type { ResponseStore } from "../../../src/services/responses";
import type { ResultsQueue } from "../../../src/services/results-queue";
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
	questionPhase: null,
	answerRevealed: false,
	startedAt: "2026-11-17T20:00:00.000Z",
	endedAt: null,
	updatedAt: "2026-11-17T20:00:00.000Z",
};

const [a, b] = [randomUUID(), randomUUID()];
const question: Question = {
	id: randomUUID(),
	collectionId: session.collectionId,
	position: 0,
	prompt: "Which?",
	explanation: "",
	revealOnClose: false,
	type: "mcq",
	content: { allowMultiple: true, options: [{ id: a, text: "A", correct: true }, { id: b, text: "B", correct: false }] },
	hasResponses: true,
	inUse: true,
	createdAt: "2026-11-17T20:00:00.000Z",
	updatedAt: "2026-11-17T20:00:00.000Z",
};

/**
 * Knows `question` in `session` with two answers, and records the order in
 * which the version and the answers are read. `versionFails` makes the
 * version read an outage.
 */
function results({ versionFails = false } = {}) {
	const reads: string[] = [];
	const responses: ResponseStore = {
		current: async () => undefined,
		submit: async () => {
			throw new Error("unused");
		},
		question: async (_ownerId, sessionId, questionId) => {
			reads.push("question");
			return sessionId === session.id && questionId === question.id ? question : undefined;
		},
		answers: async () => {
			reads.push("answers");
			const answers: Answer[] = [{ type: "mcq", optionIds: [a, b] }, { type: "mcq", optionIds: [b] }];
			return answers;
		},
	};
	const resultsQueue: ResultsQueue = {
		notify: async () => undefined,
		version: async () => {
			reads.push("version");
			if (versionFails) {
				throw new DependencyUnavailableError("valkey");
			}
			return 7;
		},
	};
	return { options: { responses, resultsQueue }, reads };
}

/** Answers `session` for the one known id and not found for any other. */
const store: LiveSessionStore = {
	start: async () => ({ session, created: true }),
	get: async (_ownerId, sessionId) => (sessionId === session.id ? session : undefined),
	setCurrentQuestion: async (_ownerId, sessionId) => {
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return session;
	},
	end: async (_ownerId, sessionId) => {
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return session;
	},
	state: async () => undefined,
	pins: async (_ownerId, sessionId) => {
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return [{ questionId: question.id, editedSincePinned: true, answeredInSession: false }];
	},
};

describe("session routes", () => {
	it("answer every request, success or failure, with Cache-Control: no-store", async () => {
		const test = createTestApp({
			routers: [
				{ path: "/api/collections/:collectionId/sessions", router: createCollectionSessionsRouter({ sessions: store }) },
				{ path: "/api/sessions", router: createSessionsRouter({ sessions: store, events: { sessionChanged: () => undefined }, ...results().options }) },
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
			["results", () => request(test.app).get(`/api/sessions/${session.id}/questions/${question.id}/results`)],
			["results missing", () => request(test.app).get(`/api/sessions/${missing}/questions/${question.id}/results`)],
			["pins", () => request(test.app).get(`/api/sessions/${session.id}/pins`)],
			["pins missing", () => request(test.app).get(`/api/sessions/${missing}/pins`)],
		] as const) {
			const res = await send().set("Cookie", ada.cookie);
			expect(res.status, label).toBeLessThan(500);
			expect(res.headers["cache-control"], label).toBe("no-store");
		}
	});
});

describe("GET /api/sessions/:sessionId/questions/:questionId/results", () => {
	async function app(options = results()) {
		const test = createTestApp({
			routers: [
				{ path: "/api/sessions", router: createSessionsRouter({ sessions: store, events: { sessionChanged: () => undefined }, ...options.options }) },
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");
		return { app: test.app, ada };
	}

	it("tallies the answers with the shared summariser and sends the question it tallied, reading the version after finding the question and before the answers", async () => {
		const tracked = results();
		const { app: test, ada } = await app(tracked);

		const res = await request(test).get(`/api/sessions/${session.id}/questions/${question.id.toUpperCase()}/results`).set("Cookie", ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(res.body).toEqual({
			results: {
				sessionId: session.id,
				questionId: question.id,
				type: "mcq",
				version: 7,
				responseCount: 2,
				options: [{ optionId: a, count: 1 }, { optionId: b, count: 2 }],
			},
			question,
		});
		expect(tracked.reads).toEqual(["question", "version", "answers"]);
	});

	it("answers 404 without reading the version or answers when the question is not found", async () => {
		const tracked = results();
		const { app: test, ada } = await app(tracked);

		const res = await request(test).get(`/api/sessions/${session.id}/questions/${randomUUID()}/results`).set("Cookie", ada.cookie);

		expect(res.status).toBe(404);
		expect(tracked.reads).toEqual(["question"]);
	});

	it("answers the owner the same 404 for a question id that is not a UUID as for an unknown one", async () => {
		const { app: test, ada } = await app();

		const malformed = await request(test).get(`/api/sessions/${session.id}/questions/abc/results`).set("Cookie", ada.cookie);
		const unknown = await request(test).get(`/api/sessions/${session.id}/questions/${randomUUID()}/results`).set("Cookie", ada.cookie);

		expect(malformed.status).toBe(404);
		expect(malformed.body).toEqual(unknown.body);
	});

	it("answers 503 when the version cannot be read", async () => {
		const { app: test, ada } = await app(results({ versionFails: true }));

		const res = await request(test).get(`/api/sessions/${session.id}/questions/${question.id}/results`).set("Cookie", ada.cookie);

		expect(res.status).toBe(503);
	});
});

describe("GET /api/sessions/:sessionId/pins", () => {
	async function app() {
		const test = createTestApp({
			routers: [
				{ path: "/api/sessions", router: createSessionsRouter({ sessions: store, events: { sessionChanged: () => undefined }, ...results().options }) },
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");
		return { app: test.app, ada };
	}

	it("answers the store's pins in the shared shape", async () => {
		const { app: test, ada } = await app();

		const res = await request(test).get(`/api/sessions/${session.id}/pins`).set("Cookie", ada.cookie);

		expect(res.status).toBe(200);
		expect(sessionPinsResponseSchema.strict().parse(res.body)).toEqual({
			pins: [{ questionId: question.id, editedSincePinned: true, answeredInSession: false }],
		});
	});

	it("answers the same 404 for an unknown session as for an id that is not a UUID", async () => {
		const { app: test, ada } = await app();

		const unknown = await request(test).get(`/api/sessions/${randomUUID()}/pins`).set("Cookie", ada.cookie);
		const malformed = await request(test).get("/api/sessions/abc/pins").set("Cookie", ada.cookie);

		expect(unknown.status).toBe(404);
		expect(malformed.status).toBe(404);
		expect(malformed.body).toEqual(unknown.body);
	});
});
