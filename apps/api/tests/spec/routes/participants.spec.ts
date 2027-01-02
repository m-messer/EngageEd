import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { type AnswerEnvelope, type ParticipantSessionResponse, QUESTION_CLOSED, TOO_MANY_RESPONSES } from "@engageed/shared";
import { AnswerError } from "@engageed/plugin-sdk";
import { createParticipantsRouter } from "../../../src/routes/participants";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { signParticipantToken, type ParticipantClaims } from "../../../src/services/participant-tokens";
import type { ParticipantStore } from "../../../src/services/participants";
import type { RateLimiter } from "../../../src/services/rate-limit";
import { ParticipantNotFoundError, QuestionClosedError, type ResponseStore } from "../../../src/services/responses";
import type { ResultsQueue } from "../../../src/services/results-queue";
import type { EvaluateQueue } from "../../../src/services/evaluate-queue";
import { createMemoryRateLimiter, createTestApp } from "../../support/auth";

// What the acceptance tests do not show about the participant routes without
// a database. The behaviour against Postgres is in
// tests/spec/acceptance/student-join.live.spec.ts.

const TOKEN = { secret: "route-unit-test-participant-secret-0123456789", ttlSeconds: 600 };
const sessionId = randomUUID();
const participantId = randomUUID();

const body = (displayName: string): ParticipantSessionResponse => ({
	participant: { id: participantId, displayName },
	session: {
		sessionId,
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		updatedAt: "2026-11-19T20:00:00.000Z",
		qa: { open: false, slot: false, perMinute: 5 },
		joinCode: "ABC234",
		collectionTitle: "Week 7",
	},
});

/** Knows one live session, ABC234, and records what it was asked. */
function fakeStore() {
	const calls: { joinCode: string; displayName: string; rejoin?: ParticipantClaims }[] = [];
	const store: ParticipantStore = {
		async join(joinCode, displayName, rejoin) {
			calls.push({ joinCode, displayName, rejoin });
			if (joinCode !== "ABC234") {
				return undefined;
			}
			return { body: body(displayName), created: rejoin?.sessionId !== sessionId };
		},
		async current(claims) {
			return claims.participantId === participantId && claims.sessionId === sessionId ? body("Sam") : undefined;
		},
	};
	return { store, calls };
}

/** Records each answer; `failWith` makes `submit` throw it instead. */
function fakeResponses() {
	const submitted: { claims: ParticipantClaims; questionId: string; answer: AnswerEnvelope }[] = [];
	const state = { failWith: undefined as Error | undefined };
	const responses: ResponseStore = {
		async current() {
			return { question: null, phase: null, answer: null, feedback: null };
		},
		async submit(claims, questionId, answer) {
			if (state.failWith) {
				throw state.failWith;
			}
			submitted.push({ claims, questionId, answer });
			return { answer, updatedAt: "2026-11-20T20:00:00.000Z" };
		},
		question: async () => undefined,
		answers: async () => ({ entries: [], groups: [] }),
	};
	return { responses, submitted, state };
}

/** Records each notify; `failing` makes it reject as an outage would. */
function fakeResultsQueue() {
	const notified: [string, string][] = [];
	const state = { failing: false };
	const resultsQueue: ResultsQueue = {
		async notify(session, question) {
			if (state.failing) {
				throw new DependencyUnavailableError("valkey");
			}
			notified.push([session, question]);
		},
		version: async () => 0,
	};
	return { resultsQueue, notified, state };
}

/**
 * Records each evaluate job (ADR-013); `failing` makes it reject as an outage
 * would. The router takes it as `evaluateQueue`.
 */
function fakeEvaluateQueue() {
	const enqueued: unknown[] = [];
	const state = { failing: false };
	const evaluateQueue: EvaluateQueue = {
		async enqueue(job) {
			if (state.failing) {
				throw new DependencyUnavailableError("valkey");
			}
			enqueued.push(job);
		},
	};
	return { evaluateQueue, enqueued, state };
}

function app(
	options: {
		store?: ParticipantStore;
		joinMaxPerIp?: number;
		responses?: ResponseStore;
		resultsQueue?: ResultsQueue;
		evaluateQueue?: EvaluateQueue;
		limiter?: RateLimiter;
		responseMaxPerParticipant?: number;
	} = {},
) {
	const router = createParticipantsRouter({
		participants: options.store ?? fakeStore().store,
		limiter: options.limiter ?? createMemoryRateLimiter(),
		limits: {
			joinMaxPerIp: options.joinMaxPerIp ?? 100,
			joinWindowSeconds: 60,
			responseMaxPerParticipant: options.responseMaxPerParticipant ?? 100,
			responseWindowSeconds: 60,
			previewMaxPerParticipant: 100,
			previewWindowSeconds: 60,
		},
		participantToken: TOKEN,
		cookie: { secure: false },
		responses: options.responses ?? fakeResponses().responses,
		resultsQueue: options.resultsQueue ?? fakeResultsQueue().resultsQueue,
		evaluateQueue: options.evaluateQueue ?? fakeEvaluateQueue().evaluateQueue,
	});
	return createTestApp({ routers: [{ path: "/api/participants", router }] }).app;
}

const validCookie = () => `engageed_participant=${signParticipantToken({ participantId, sessionId }, TOKEN)}`;

describe("POST /api/participants", () => {
	it("passes the normalised code and name to the store, and answers 201 with a cookie for the participant", async () => {
		const { store, calls } = fakeStore();

		const res = await request(app({ store })).post("/api/participants").send({ joinCode: " abc234 ", displayName: " Sam " });

		expect(res.status).toBe(201);
		expect(res.body).toEqual(body("Sam"));
		expect(calls).toEqual([{ joinCode: "ABC234", displayName: "Sam", rejoin: undefined }]);
		expect(String(res.headers["set-cookie"])).toMatch(/^engageed_participant=v1\./);
	});

	it("hands the store the claims of a valid token, and answers 200 when it renamed", async () => {
		const { store, calls } = fakeStore();

		const res = await request(app({ store }))
			.post("/api/participants")
			.set("Cookie", validCookie())
			.send({ joinCode: "ABC234", displayName: "Samantha" });

		expect(res.status).toBe(200);
		expect(calls[0].rejoin).toEqual({ participantId, sessionId });
	});

	it("ignores a token that does not verify", async () => {
		const { store, calls } = fakeStore();

		await request(app({ store }))
			.post("/api/participants")
			.set("Cookie", "engageed_participant=v1.forged.token")
			.send({ joinCode: "ABC234", displayName: "Sam" })
			.expect(201);

		expect(calls[0].rejoin).toBeUndefined();
	});

	it("answers 404 with the contract's message, and no cookie, when the store finds no live session", async () => {
		const res = await request(app()).post("/api/participants").send({ joinCode: "XYZ234", displayName: "Sam" });

		expect(res.status).toBe(404);
		expect(res.body).toEqual({ error: "No live session has that join code." });
		expect(res.headers["set-cookie"]).toBeUndefined();
	});

	it("does not reach the store once the address is over the limit", async () => {
		const { store, calls } = fakeStore();
		const test = app({ store, joinMaxPerIp: 1 });

		await request(test).post("/api/participants").send({ joinCode: "ABC234", displayName: "Sam" }).expect(201);
		await request(test).post("/api/participants").send({ joinCode: "ABC234", displayName: "Sam" }).expect(429);

		expect(calls).toHaveLength(1);
	});

	it("answers with Cache-Control: no-store", async () => {
		const res = await request(app()).post("/api/participants").send({ joinCode: "ABC234", displayName: "Sam" });

		expect(res.headers["cache-control"]).toBe("no-store");
	});
});

describe("GET /api/participants/me", () => {
	it("answers 200 with the store's participant for a valid token, with Cache-Control: no-store", async () => {
		const res = await request(app()).get("/api/participants/me").set("Cookie", validCookie());

		expect(res.status).toBe(200);
		expect(res.body).toEqual(body("Sam"));
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("answers 401 and clears the cookie when the store no longer has the participant", async () => {
		const gone = `engageed_participant=${signParticipantToken({ participantId: randomUUID(), sessionId }, TOKEN)}`;

		const res = await request(app()).get("/api/participants/me").set("Cookie", gone);

		expect(res.status).toBe(401);
		expect(String(res.headers["set-cookie"])).toMatch(/^engageed_participant=;/);
	});
});

describe("GET /api/participants/me/question", () => {
	it("answers 200 with the store's view for the token's claims, with Cache-Control: no-store", async () => {
		const res = await request(app()).get("/api/participants/me/question").set("Cookie", validCookie());

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ question: null, phase: null, answer: null, feedback: null });
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("answers 401 and clears the cookie when the store no longer has the participant", async () => {
		const { responses } = fakeResponses();
		responses.current = async () => undefined;

		const res = await request(app({ responses })).get("/api/participants/me/question").set("Cookie", validCookie());

		expect(res.status).toBe(401);
		expect(String(res.headers["set-cookie"])).toMatch(/^engageed_participant=;/);
	});
});

describe("PUT /api/participants/me/response", () => {
	const questionId = randomUUID();
	const optionId = randomUUID();
	const sent = { questionId: questionId.toUpperCase(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId.toUpperCase()] } };
	const put = (test: ReturnType<typeof app>, body: object = sent, cookie = validCookie()) =>
		request(test).put("/api/participants/me/response").set("Cookie", cookie).send(body);

	it("stores the parsed answer for the token's claims, then tells the results queue, and answers 200 with what was stored", async () => {
		const { responses, submitted } = fakeResponses();
		const { resultsQueue, notified } = fakeResultsQueue();

		const res = await put(app({ responses, resultsQueue }));

		expect(res.status, res.text).toBe(200);
		expect(res.body).toEqual({ answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId] }, updatedAt: "2026-11-20T20:00:00.000Z" });
		expect(submitted).toEqual([{ claims: { participantId, sessionId }, questionId, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId] } }]);
		expect(notified).toEqual([[sessionId, questionId]]);
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("answers 401 before parsing the body when there is no token that verifies", async () => {
		const { responses, submitted } = fakeResponses();

		const missing = await request(app({ responses })).put("/api/participants/me/response").send({});
		const bad = await put(app({ responses }), {}, "engageed_participant=v1.forged.token");

		expect(missing.status).toBe(401);
		expect(bad.status).toBe(401);
		expect(String(bad.headers["set-cookie"])).toMatch(/^engageed_participant=;/);
		expect(submitted).toEqual([]);
	});

	it("answers 400 to a body that is not an answer without counting it against the limit", async () => {
		const limiter = createMemoryRateLimiter();
		const test = app({ limiter, responseMaxPerParticipant: 1 });

		expect((await put(test, { questionId })).status).toBe(400);
		expect((await put(test)).status).toBe(200);
	});

	it("answers 429 TOO_MANY_RESPONSES with Retry-After past the participant's limit, storing and queueing nothing", async () => {
		const { responses, submitted } = fakeResponses();
		const { resultsQueue, notified } = fakeResultsQueue();
		const test = app({ responses, resultsQueue, responseMaxPerParticipant: 1 });

		await put(test).expect(200);
		const refused = await put(test);

		expect(refused.status).toBe(429);
		expect(refused.body).toEqual({ error: TOO_MANY_RESPONSES });
		expect(Number(refused.headers["retry-after"])).toBeGreaterThanOrEqual(1);
		expect(submitted).toHaveLength(1);
		expect(notified).toHaveLength(1);
	});

	it("maps the store's refusals: closed 409, an answer that does not fit 400 with its message, a gone participant 401", async () => {
		const { responses, state } = fakeResponses();
		const { resultsQueue, notified } = fakeResultsQueue();
		const test = app({ responses, resultsQueue });

		state.failWith = new QuestionClosedError();
		const closed = await put(test);
		state.failWith = new AnswerError("You can choose only one option.");
		const unfit = await put(test);
		state.failWith = new ParticipantNotFoundError();
		const gone = await put(test);

		expect([closed.status, closed.body]).toEqual([409, { error: QUESTION_CLOSED }]);
		expect([unfit.status, unfit.body]).toEqual([400, { error: "You can choose only one option." }]);
		expect(gone.status).toBe(401);
		expect(String(gone.headers["set-cookie"])).toMatch(/^engageed_participant=;/);
		expect(notified).toEqual([]);
	});

	it("queues no check for a multiple-choice answer, which has no checker (F12, ADR-013)", async () => {
		const { resultsQueue, notified } = fakeResultsQueue();
		const { evaluateQueue, enqueued } = fakeEvaluateQueue();
		const test = app({ resultsQueue, evaluateQueue });

		const first = await put(test);
		const replaced = await put(test);

		expect([first.status, replaced.status]).toEqual([200, 200]);
		expect(notified).toHaveLength(2);
		expect(enqueued).toEqual([]);
	});

	it("answers a multiple-choice answer 200 even while the evaluate queue is down, since it queues no check", async () => {
		const { evaluateQueue, state } = fakeEvaluateQueue();
		state.failing = true;

		const res = await put(app({ evaluateQueue }));

		expect(res.status, res.text).toBe(200);
	});

	it("answers 503 when the results queue is down, after the answer was stored", async () => {
		const { responses, submitted } = fakeResponses();
		const { resultsQueue, state } = fakeResultsQueue();
		state.failing = true;

		const res = await put(app({ responses, resultsQueue }));

		expect(res.status).toBe(503);
		expect(submitted).toHaveLength(1);
	});
});
