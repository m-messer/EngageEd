import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { type AnswerEnvelope as Answer, type QuestionEnvelope as Question, type Session, type SessionQaSettings, sessionPinsResponseSchema, sessionResponseSchema, type SessionState } from "@engageed/shared";
import { createCollectionSessionsRouter, createSessionsRouter, SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { CollectionNotFoundError } from "../../../src/services/collections";
import { InvalidSessionHistoryCursorError, SessionNotFoundError, type LiveSessionStore, toSessionState } from "../../../src/services/live-sessions";
import type { PresenterStore } from "../../../src/services/presenters";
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
	resultsShown: false,
	startedAt: "2026-11-17T20:00:00.000Z",
	endedAt: null,
	updatedAt: "2026-11-17T20:00:00.000Z",
	qa: { enabled: false, perMinute: 5 },
};

const [a, b] = [randomUUID(), randomUUID()];
const question: Question = {
	id: randomUUID(),
	collectionId: session.collectionId,
	position: 0,
	prompt: "Which?",
	explanation: "",
	revealOnClose: false,
	type: "io.github.m-messer.engageed.mcq",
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
			const answers: Answer[] = [{ type: "io.github.m-messer.engageed.mcq", optionIds: [a, b] }, { type: "io.github.m-messer.engageed.mcq", optionIds: [b] }];
			return { entries: answers.map((answer) => ({ answer, evaluation: null })), groups: [] };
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

/** `session` as closing its question answers it: still on screen, closed, not revealed. */
const closedSession: Session = {
	...session,
	currentQuestionId: question.id,
	questionPhase: "closed",
	answerRevealed: false,
	updatedAt: "2026-11-17T20:00:01.000Z",
};

/** The session ids the store was asked to close a question of, in order. */
const closeCalls: string[] = [];

/** The question ids the store was asked to close, in order. */
const closedQuestionIds: string[] = [];

/**
 * ADR-011's close, assumed to be `closeQuestion(ownerId, sessionId, questionId)`
 * on the store. Spread into the store below so that this file still
 * type-checks before LiveSessionStore declares it.
 */
const closing = {
	closeQuestion: async (_ownerId: string, sessionId: string, questionId: string) => {
		closeCalls.push(sessionId);
		closedQuestionIds.push(questionId);
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return closedSession;
	},
};

/** The calls the store was asked to reveal or hide an answer with, in order. */
const revealCalls: { ownerId: string; sessionId: string; questionId: string; revealed: boolean }[] = [];

/**
 * ADR-011's reveal and hide, assumed to be
 * `setAnswerRevealed(ownerId, sessionId, questionId, revealed)` on the store, answering
 * the closed session with the flag set. Spread in like `closing`.
 */
const revealing = {
	setAnswerRevealed: async (ownerId: string, sessionId: string, questionId: string, revealed: boolean) => {
		revealCalls.push({ ownerId, sessionId, questionId, revealed });
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return { ...closedSession, answerRevealed: revealed, updatedAt: "2026-11-17T20:00:02.000Z" };
	},
};

/** The calls the store was asked to show or hide results with, in order. */
const showCalls: { ownerId: string; sessionId: string; questionId: string; shown: boolean }[] = [];

/**
 * ADR-017's results toggle, assumed to be the store's `setResultsShown`,
 * taking the owner, the session, the question named and whether results are
 * shown, in that order, and answering the open session with the flag set.
 * Spread in like `closing`, so that this file still type-checks before
 * LiveSessionStore declares it.
 */
const showing = {
	setResultsShown: async (ownerId: string, sessionId: string, questionId: string, shown: boolean) => {
		showCalls.push({ ownerId, sessionId, questionId, shown });
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return { ...session, currentQuestionId: question.id, questionPhase: "open" as const, resultsShown: shown, updatedAt: "2026-11-17T20:00:03.000Z" };
	},
};
/** The calls the store was asked to set a session's Q&A with, in order. */
const qaCalls: { sessionId: string; settings: SessionQaSettings }[] = [];

/** Answers `session` for the one known id and not found for any other. */
const store: LiveSessionStore = {
	...closing,
	...revealing,
	...showing,
	setQa: async (_ownerId, sessionId, settings) => {
		qaCalls.push({ sessionId, settings });
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return { ...session, qa: settings, updatedAt: "2026-11-17T20:00:03.000Z" };
	},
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
	// Nothing this fake answers has a Q&A slot on screen.
	stateOf: (given) => toSessionState(given, false),
	pins: async (_ownerId, sessionId) => {
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return [{ questionId: question.id, editedSincePinned: true, answeredInSession: false }];
	},
	ownsCollection: async (_ownerId, collectionId) => collectionId === session.collectionId,
	history: async (_ownerId, collectionId, cursor) => {
		if (collectionId !== session.collectionId) {
			throw new CollectionNotFoundError();
		}
		if (cursor === "stale") {
			throw new InvalidSessionHistoryCursorError();
		}
		return { sessions: [], nextCursor: null };
	},
	shownQuestions: async (_ownerId, sessionId) => {
		if (sessionId !== session.id) {
			throw new SessionNotFoundError();
		}
		return [{ question, unreadable: false, deleted: false, responseCount: 2, shownOrder: 1, positionWhenShown: 0 }];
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
			["close", () => request(test.app).post(`/api/sessions/${session.id}/close-question`).send({ questionId: question.id })],
			["close missing", () => request(test.app).post(`/api/sessions/${missing}/close-question`).send({ questionId: question.id })],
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
				type: "io.github.m-messer.engageed.mcq",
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

describe("POST /api/sessions/:sessionId/close-question", () => {
	async function app() {
		const told: SessionState[] = [];
		const test = createTestApp({
			routers: [
				{
					path: "/api/sessions",
					router: createSessionsRouter({ sessions: store, events: { sessionChanged: (state) => told.push(state) }, ...results().options }),
				},
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");
		closeCalls.length = 0;
		closedQuestionIds.length = 0;
		return { app: test.app, ada, told };
	}

	it("answers 200 with the session the store closed, and then tells everyone watching its state", async () => {
		const { app: test, ada, told } = await app();

		const res = await request(test).post(`/api/sessions/${session.id}/close-question`).set("Cookie", ada.cookie).send({ questionId: question.id });

		expect(res.status, res.text).toBe(200);
		expect(sessionResponseSchema.strict().parse(res.body)).toEqual({ session: closedSession });
		expect(closeCalls).toEqual([session.id]);
		expect(told).toEqual([
			{
				sessionId: session.id,
				status: "live",
				currentQuestionId: question.id,
				questionPhase: "closed",
				answerRevealed: false,
				resultsShown: false,
				updatedAt: closedSession.updatedAt,
				qa: { open: false, slot: false, perMinute: 5 },
			},
		]);
		expect(Object.keys(told[0]).sort()).toEqual(["answerRevealed", "currentQuestionId", "qa", "questionPhase", "resultsShown", "sessionId", "status", "updatedAt"]);
	});

	it("passes the store the session id in lower case, as the reveal route does", async () => {
		const { app: test, ada } = await app();

		await request(test)
			.post(`/api/sessions/${session.id.toUpperCase()}/close-question`)
			.set("Cookie", ada.cookie)
			.send({ questionId: question.id })
			.expect(200);

		expect(closeCalls).toEqual([session.id]);
	});

	it("passes the store the question named, in lower case", async () => {
		const { app: test, ada } = await app();

		await request(test)
			.post(`/api/sessions/${session.id}/close-question`)
			.set("Cookie", ada.cookie)
			.send({ questionId: question.id.toUpperCase() })
			.expect(200);

		expect(closeCalls).toEqual([session.id]);
		expect(closedQuestionIds).toEqual([question.id]);
	});

	it("answers 400 to a body without the question's UUID or with other keys without asking the store or telling anyone", async () => {
		const { app: test, ada, told } = await app();

		for (const body of [{}, { extra: true }, { questionId: "not-a-uuid" }, { questionId: question.id, extra: true }, []]) {
			const res = await request(test).post(`/api/sessions/${session.id}/close-question`).set("Cookie", ada.cookie).send(body);
			expect(res.status, JSON.stringify(body)).toBe(400);
			expect(typeof res.body.error).toBe("string");
		}
		expect(closeCalls).toEqual([]);
		expect(told).toEqual([]);
	});

	it("answers the same 404 for an unknown session as for an id that is not a UUID, telling no one", async () => {
		const { app: test, ada, told } = await app();

		const unknown = await request(test).post(`/api/sessions/${randomUUID()}/close-question`).set("Cookie", ada.cookie).send({ questionId: question.id });
		const malformed = await request(test).post("/api/sessions/abc/close-question").set("Cookie", ada.cookie).send({ questionId: question.id });

		expect(unknown.status).toBe(404);
		expect(malformed.status).toBe(404);
		expect(malformed.body).toEqual(unknown.body);
		expect(told).toEqual([]);
	});
});

describe("PUT /api/sessions/:sessionId/answer-revealed", () => {
	async function app() {
		const told: SessionState[] = [];
		const test = createTestApp({
			routers: [
				{
					path: "/api/sessions",
					router: createSessionsRouter({ sessions: store, events: { sessionChanged: (state) => told.push(state) }, ...results().options }),
				},
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");
		revealCalls.length = 0;
		return { app: test.app, ada, told };
	}

	it("answers 200 with the session the store revealed or hid the answer of, and then tells everyone watching its state, eight keys and no more", async () => {
		const { app: test, ada, told } = await app();

		for (const revealed of [true, false]) {
			const res = await request(test).put(`/api/sessions/${session.id.toUpperCase()}/answer-revealed`).set("Cookie", ada.cookie).send({ questionId: question.id, revealed });

			expect(res.status, res.text).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
			expect(sessionResponseSchema.strict().parse(res.body)).toEqual({
				session: { ...closedSession, answerRevealed: revealed, updatedAt: "2026-11-17T20:00:02.000Z" },
			});
		}
		expect(revealCalls.map(({ sessionId, revealed }) => ({ sessionId, revealed }))).toEqual([
			{ sessionId: session.id, revealed: true },
			{ sessionId: session.id, revealed: false },
		]);
		expect(new Set(revealCalls.map(({ ownerId }) => ownerId)).size).toBe(1);
		expect(told).toEqual(
			[true, false].map((revealed) => ({
				sessionId: session.id,
				status: "live",
				currentQuestionId: question.id,
				questionPhase: "closed",
				answerRevealed: revealed,
				resultsShown: false,
				updatedAt: "2026-11-17T20:00:02.000Z",
				qa: { open: false, slot: false, perMinute: 5 },
			})),
		);
		for (const state of told) {
			expect(Object.keys(state).sort()).toEqual(["answerRevealed", "currentQuestionId", "qa", "questionPhase", "resultsShown", "sessionId", "status", "updatedAt"]);
		}
	});

	it("passes the store the question named, in lower case", async () => {
		const { app: test, ada } = await app();

		await request(test)
			.put(`/api/sessions/${session.id}/answer-revealed`)
			.set("Cookie", ada.cookie)
			.send({ questionId: question.id.toUpperCase(), revealed: true })
			.expect(200);

		expect(revealCalls.map(({ sessionId, questionId, revealed }) => ({ sessionId, questionId, revealed }))).toEqual([
			{ sessionId: session.id, questionId: question.id, revealed: true },
		]);
	});

	it("answers 400 to a body without a boolean revealed or the question's UUID without asking the store or telling anyone", async () => {
		const { app: test, ada, told } = await app();

		const questionId = question.id;
		for (const body of [
			{ questionId },
			{ questionId, revealed: "true" },
			{ questionId, revealed: 1 },
			{ questionId, revealed: null },
			{ revealed: true },
			{ questionId: "not-a-uuid", revealed: true },
			[],
		]) {
			const res = await request(test).put(`/api/sessions/${session.id}/answer-revealed`).set("Cookie", ada.cookie).send(body);
			expect(res.status, JSON.stringify(body)).toBe(400);
			expect(typeof res.body.error).toBe("string");
		}
		// Sent as raw JSON: supertest sends a bare string as a form, which the guard refuses with 415.
		for (const rawBody of ["null", "true"]) {
			const res = await request(test)
				.put(`/api/sessions/${session.id}/answer-revealed`)
				.set("Cookie", ada.cookie)
				.set("Content-Type", "application/json")
				.send(rawBody);
			expect(res.status, rawBody).toBe(400);
			expect(typeof res.body.error).toBe("string");
		}
		expect(revealCalls).toEqual([]);
		expect(told).toEqual([]);
	});

	it("answers the same 404 for an unknown session as for an id that is not a UUID, with no-store, telling no one", async () => {
		const { app: test, ada, told } = await app();

		const body = { questionId: question.id, revealed: true };
		const unknown = await request(test).put(`/api/sessions/${randomUUID()}/answer-revealed`).set("Cookie", ada.cookie).send(body);
		const malformed = await request(test).put("/api/sessions/abc/answer-revealed").set("Cookie", ada.cookie).send(body);

		expect(unknown.status).toBe(404);
		expect(malformed.status).toBe(404);
		expect(unknown.body).toEqual({ error: SESSION_NOT_FOUND });
		expect(malformed.body).toEqual(unknown.body);
		expect(unknown.headers["cache-control"]).toBe("no-store");
		expect(told).toEqual([]);
	});

	it("answers 401 signed out without asking the store", async () => {
		const { app: test, told } = await app();

		const res = await request(test).put(`/api/sessions/${session.id}/answer-revealed`).send({ questionId: question.id, revealed: true });

		expect(res.status).toBe(401);
		expect(revealCalls).toEqual([]);
		expect(told).toEqual([]);
	});
});

describe("PUT /api/sessions/:sessionId/results-shown", () => {
	async function app() {
		const told: SessionState[] = [];
		const test = createTestApp({
			routers: [
				{
					path: "/api/sessions",
					router: createSessionsRouter({ sessions: store, events: { sessionChanged: (state) => told.push(state) }, ...results().options }),
				},
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");
		showCalls.length = 0;
		return { app: test.app, ada, told };
	}

	const shownSession = (shown: boolean): Session => ({
		...session,
		currentQuestionId: question.id,
		questionPhase: "open",
		resultsShown: shown,
		updatedAt: "2026-11-17T20:00:03.000Z",
	});

	it("answers 200 with the session the store showed or hid the results of, and then tells everyone watching its state, eight keys and no more", async () => {
		const { app: test, ada, told } = await app();

		for (const shown of [true, false]) {
			const res = await request(test).put(`/api/sessions/${session.id.toUpperCase()}/results-shown`).set("Cookie", ada.cookie).send({ questionId: question.id, shown });

			expect(res.status, res.text).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
			expect(sessionResponseSchema.strict().parse(res.body)).toEqual({ session: shownSession(shown) });
		}
		expect(showCalls.map(({ sessionId, shown }) => ({ sessionId, shown }))).toEqual([
			{ sessionId: session.id, shown: true },
			{ sessionId: session.id, shown: false },
		]);
		expect(new Set(showCalls.map(({ ownerId }) => ownerId)).size).toBe(1);
		expect(told).toEqual(
			[true, false].map((shown) => ({
				sessionId: session.id,
				status: "live",
				currentQuestionId: question.id,
				questionPhase: "open",
				answerRevealed: false,
				resultsShown: shown,
				updatedAt: "2026-11-17T20:00:03.000Z",
				qa: { open: false, slot: false, perMinute: 5 },
			})),
		);
		for (const state of told) {
			expect(Object.keys(state).sort()).toEqual(["answerRevealed", "currentQuestionId", "qa", "questionPhase", "resultsShown", "sessionId", "status", "updatedAt"]);
		}
	});

	it("passes the store the question named, in lower case", async () => {
		const { app: test, ada } = await app();

		await request(test)
			.put(`/api/sessions/${session.id}/results-shown`)
			.set("Cookie", ada.cookie)
			.send({ questionId: question.id.toUpperCase(), shown: true })
			.expect(200);

		expect(showCalls.map(({ sessionId, questionId, shown }) => ({ sessionId, questionId, shown }))).toEqual([
			{ sessionId: session.id, questionId: question.id, shown: true },
		]);
	});

	it("answers 400 to a body without a boolean shown or the question's UUID without asking the store or telling anyone", async () => {
		const { app: test, ada, told } = await app();

		const questionId = question.id;
		for (const body of [
			{ questionId },
			{ questionId, shown: "true" },
			{ questionId, shown: 1 },
			{ questionId, shown: null },
			{ questionId, revealed: true },
			{ shown: true },
			{ questionId: "not-a-uuid", shown: true },
			[],
		]) {
			const res = await request(test).put(`/api/sessions/${session.id}/results-shown`).set("Cookie", ada.cookie).send(body);
			expect(res.status, JSON.stringify(body)).toBe(400);
			expect(typeof res.body.error).toBe("string");
		}
		// Sent as raw JSON: supertest sends a bare string as a form, which the guard refuses with 415.
		for (const rawBody of ["null", "true"]) {
			const res = await request(test)
				.put(`/api/sessions/${session.id}/results-shown`)
				.set("Cookie", ada.cookie)
				.set("Content-Type", "application/json")
				.send(rawBody);
			expect(res.status, rawBody).toBe(400);
			expect(typeof res.body.error).toBe("string");
		}
		expect(showCalls).toEqual([]);
		expect(told).toEqual([]);
	});

	it("answers the same 404 for an unknown session as for an id that is not a UUID, with no-store, telling no one", async () => {
		const { app: test, ada, told } = await app();

		const body = { questionId: question.id, shown: true };
		const unknown = await request(test).put(`/api/sessions/${randomUUID()}/results-shown`).set("Cookie", ada.cookie).send(body);
		const malformed = await request(test).put("/api/sessions/abc/results-shown").set("Cookie", ada.cookie).send(body);

		expect(unknown.status).toBe(404);
		expect(malformed.status).toBe(404);
		expect(unknown.body).toEqual({ error: SESSION_NOT_FOUND });
		expect(malformed.body).toEqual(unknown.body);
		expect(unknown.headers["cache-control"]).toBe("no-store");
		expect(told).toEqual([]);
	});

	it("answers 401 signed out without asking the store", async () => {
		const { app: test, told } = await app();

		const res = await request(test).put(`/api/sessions/${session.id}/results-shown`).send({ questionId: question.id, shown: true });

		expect(res.status).toBe(401);
		expect(showCalls).toEqual([]);
		expect(told).toEqual([]);
	});
});

describe("PUT /api/sessions/:sessionId/qa", () => {
	async function app() {
		const told: SessionState[] = [];
		const test = createTestApp({
			routers: [
				{
					path: "/api/sessions",
					router: createSessionsRouter({ sessions: store, events: { sessionChanged: (state) => told.push(state) }, ...results().options }),
				},
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");
		qaCalls.length = 0;
		return { app: test.app, ada, told };
	}

	it("passes the store the session id in lower case and the settings, answers its session and then tells everyone watching once", async () => {
		const { app: test, ada, told } = await app();

		const res = await request(test)
			.put(`/api/sessions/${session.id.toUpperCase()}/qa`)
			.set("Cookie", ada.cookie)
			.send({ enabled: true, perMinute: 12 });

		expect(res.status, res.text).toBe(200);
		expect(qaCalls).toEqual([{ sessionId: session.id, settings: { enabled: true, perMinute: 12 } }]);
		expect(sessionResponseSchema.strict().parse(res.body).session.qa).toEqual({ enabled: true, perMinute: 12 });
		expect(told).toHaveLength(1);
		expect(told[0].qa).toEqual({ open: true, slot: false, perMinute: 12 });
	});

	it("answers the 404 for an id that is not a UUID without reading the body, asking the store or telling anyone", async () => {
		const { app: test, ada, told } = await app();

		const res = await request(test).put("/api/sessions/abc/qa").set("Cookie", ada.cookie).send({ enabled: "yes" });

		expect(res.status).toBe(404);
		expect(res.body).toEqual({ error: SESSION_NOT_FOUND });
		expect(qaCalls).toEqual([]);
		expect(told).toEqual([]);
	});
});

describe("GET /api/collections/:collectionId/sessions", () => {
	async function app() {
		const test = createTestApp({
			routers: [{ path: "/api/collections/:collectionId/sessions", router: createCollectionSessionsRouter({ sessions: store }) }],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");
		return { test: test.app, ada };
	}

	it("answers the store's page with no-store", async () => {
		const { test, ada } = await app();

		const res = await request(test).get(`/api/collections/${session.collectionId}/sessions`).set("Cookie", ada.cookie);

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ sessions: [], nextCursor: null });
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("answers 400 to the cursor the store refuses", async () => {
		const { test, ada } = await app();

		const res = await request(test).get(`/api/collections/${session.collectionId}/sessions?cursor=stale`).set("Cookie", ada.cookie);

		expect(res.status).toBe(400);
	});

	it("answers 404, not 400, to a collection that is not theirs with a query the schema refuses", async () => {
		const { test, ada } = await app();

		const res = await request(test).get(`/api/collections/${randomUUID()}/sessions?limit=5`).set("Cookie", ada.cookie);

		expect(res.status).toBe(404);
	});
});

describe("GET /api/sessions/:sessionId/questions", () => {
	it("answers the store's questions, and 404 for another session", async () => {
		const test = createTestApp({
			routers: [{ path: "/api/sessions", router: createSessionsRouter({ sessions: store, events: { sessionChanged: () => undefined }, ...results().options }) }],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");

		const found = await request(test.app).get(`/api/sessions/${session.id}/questions`).set("Cookie", ada.cookie);
		const missing = await request(test.app).get(`/api/sessions/${randomUUID()}/questions`).set("Cookie", ada.cookie);

		expect(found.status).toBe(200);
		expect(found.body).toEqual({ questions: [{ question, unreadable: false, deleted: false, responseCount: 2, shownOrder: 1, positionWhenShown: 0 }] });
		expect(found.headers["cache-control"]).toBe("no-store");
		expect(missing.status).toBe(404);
		expect(missing.body).toEqual({ error: SESSION_NOT_FOUND });
	});
});

describe("DELETE /api/sessions/:sessionId/presenters", () => {
	it("drops the sockets of the rows it revoked, and of none when the session is not found", async () => {
		const revoked = [randomUUID(), randomUUID()];
		const steps: string[] = [];
		const presenters: PresenterStore = {
			createCode: () => Promise.reject(new Error("unused")),
			pair: () => Promise.reject(new Error("unused")),
			count: () => Promise.reject(new Error("unused")),
			disconnect: async (_ownerId, sessionId) => {
				if (sessionId !== session.id) {
					throw new SessionNotFoundError();
				}
				return revoked;
			},
		};
		const test = createTestApp({
			routers: [
				{
					path: "/api/sessions",
					router: createSessionsRouter({
						sessions: store,
						events: {
							sessionChanged: () => undefined,
							presentersDisconnected: (presenterIds) => steps.push(`dropped ${presenterIds.join(",")}`),
						},
						presenters,
						...results().options,
					}),
				},
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");

		const res = await request(test.app).delete(`/api/sessions/${session.id}/presenters`).set("Cookie", ada.cookie).send({});
		expect(res.status).toBe(204);
		expect(steps).toEqual([`dropped ${revoked.join(",")}`]);
		const missing = await request(test.app).delete(`/api/sessions/${randomUUID()}/presenters`).set("Cookie", ada.cookie).send({});
		expect(missing.status).toBe(404);
		expect(steps).toHaveLength(1);
	});
});

describe("the session:state each change pushes (F18)", () => {
	it("is the store's state of the session it answered, so whether a Q&A slot is on screen comes from the store", async () => {
		const told: SessionState[] = [];
		const slotStore: LiveSessionStore = { ...store, stateOf: (given) => toSessionState(given, true) };
		const test = createTestApp({
			routers: [
				{
					path: "/api/sessions",
					router: createSessionsRouter({ sessions: slotStore, events: { sessionChanged: (state) => told.push(state) }, ...results().options }),
				},
			],
		});
		const ada = await signIn(test.app, test.oidc, "Ada");

		const res = await request(test.app).post(`/api/sessions/${session.id}/close-question`).set("Cookie", ada.cookie).send({ questionId: question.id });

		expect(res.status, res.text).toBe(200);
		expect(told.map((state) => state.qa.slot)).toEqual([true]);
	});
});
