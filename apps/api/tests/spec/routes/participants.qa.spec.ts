import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { QA_CLOSED, QA_QUESTION_NOT_FOUND, QA_SESSION_FULL, type QaQuestion, tooManyQaQuestions } from "@engageed/shared";
import { createParticipantsRouter, NOT_JOINED } from "../../../src/routes/participants";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { signParticipantToken, type ParticipantClaims } from "../../../src/services/participant-tokens";
import type { ParticipantStore } from "../../../src/services/participants";
import {
	type QaAskingState,
	QaClosedError,
	QaQuestionNotFoundError,
	QaSessionFullError,
	type QaStore,
} from "../../../src/services/qa";
import type { RateLimiter } from "../../../src/services/rate-limit";
import { ParticipantNotFoundError, type ResponseStore } from "../../../src/services/responses";
import type { ResultsQueue } from "../../../src/services/results-queue";
import { createMemoryRateLimiter, createTestApp } from "../../support/auth";

// What the acceptance tests do not show about the Q&A participant routes
// (F18) without a database: the order of their checks, what they tell the
// instructor room, and how they answer for a participant who is gone or an
// outage. The behaviour against Postgres and Valkey is in
// tests/spec/acceptance/qa-ask.live.spec.ts.

const TOKEN = { secret: "route-unit-test-participant-secret-0123456789", ttlSeconds: 600 };
const claims: ParticipantClaims = { participantId: randomUUID(), sessionId: randomUUID() };
const cookie = `engageed_participant=${signParticipantToken(claims, TOKEN)}`;

const stored: QaQuestion = { id: randomUUID(), text: "Why?", askedAt: "2027-01-01T10:00:00.000Z", questionId: null };

/** Answers as `state` says, recording each call; `failWith` makes every call throw it. */
function fakeQa(state: { asking?: QaAskingState; failWith?: Error; own?: QaQuestion[] } = {}) {
	const calls: string[] = [];
	const fail = () => {
		if (state.failWith) {
			throw state.failWith;
		}
	};
	const qa: QaStore = {
		async askingState() {
			calls.push("askingState");
			fail();
			return state.asking;
		},
		async ask(_claims, text) {
			calls.push(`ask ${text}`);
			fail();
			return { ...stored, text };
		},
		async withdraw(_claims, id) {
			calls.push(`withdraw ${id}`);
			fail();
		},
		async own() {
			calls.push("own");
			fail();
			return state.own?.map(({ id, text, askedAt }) => ({ id, text, askedAt }));
		},
		async forSession() {
			return undefined;
		},
	};
	return { qa, calls };
}

/** Records every limiter attempt, then defers to an in-memory limiter. */
function recordingLimiter() {
	const attempts: { key: string; limit: number; windowMs: number }[] = [];
	const inner = createMemoryRateLimiter();
	const limiter: RateLimiter = {
		async attempt(rules, windowMs) {
			attempts.push(...rules.map((rule) => ({ ...rule, windowMs })));
			return inner.attempt(rules, windowMs);
		},
		forgive: (reset, refund) => inner.forgive(reset, refund),
	};
	return { limiter, attempts };
}

function app(qa: QaStore, limiter: RateLimiter = createMemoryRateLimiter()) {
	const events: [string, string, unknown][] = [];
	const router = createParticipantsRouter({
		participants: {} as ParticipantStore,
		limiter,
		limits: {
			joinMaxPerIp: 100,
			joinWindowSeconds: 60,
			responseMaxPerParticipant: 100,
			responseWindowSeconds: 60,
			previewMaxPerParticipant: 100,
			previewWindowSeconds: 60,
		},
		participantToken: TOKEN,
		cookie: { secure: false },
		keyPrefix: "test:",
		responses: {} as ResponseStore,
		resultsQueue: {} as ResultsQueue,
		qa,
		events: {
			toInstructors(sessionId, event, ...payload) {
				events.push([sessionId, event, payload[0]]);
			},
		},
	});
	return { app: createTestApp({ routers: [{ path: "/api/participants", router }] }).app, events };
}

const ask = (target: ReturnType<typeof app>, text = "Why?") =>
	request(target.app).post("/api/participants/me/qa").set("Cookie", cookie).send({ text });
const withdraw = (target: ReturnType<typeof app>, id: string) =>
	request(target.app).delete("/api/participants/me/qa").set("Cookie", cookie).send({ id });

const clearsCookie = (res: request.Response) => String(res.headers["set-cookie"] ?? "").includes("engageed_participant=;");

describe("POST /api/participants/me/qa", () => {
	it("counts against a minute's window per participant at the session's limit, then stores and tells the instructors", async () => {
		const { qa, calls } = fakeQa({ asking: { open: true, perMinute: 7 } });
		const { limiter, attempts } = recordingLimiter();
		const target = app(qa, limiter);

		const res = await ask(target, "  Why?  ");

		expect(res.status, res.text).toBe(201);
		expect(res.body).toEqual({ question: { id: stored.id, text: "Why?", askedAt: stored.askedAt } });
		expect(attempts).toEqual([{ key: `test:qa:participant:${claims.participantId}`, limit: 7, windowMs: 60_000 }]);
		expect(calls).toEqual(["askingState", "ask Why?"]);
		expect(target.events).toEqual([[claims.sessionId, "qa:asked", stored]]);
	});

	it("refuses as closed before counting, so a closed ask never uses up the limit", async () => {
		const { qa, calls } = fakeQa({ asking: { open: false, perMinute: 5 } });
		const { limiter, attempts } = recordingLimiter();
		const target = app(qa, limiter);

		const res = await ask(target);

		expect(res.status).toBe(409);
		expect(res.body).toEqual({ error: QA_CLOSED });
		expect(attempts).toEqual([]);
		expect(calls).toEqual(["askingState"]);
		expect(target.events).toEqual([]);
	});

	it("names the limit and storing nothing when it is reached", async () => {
		const { qa, calls } = fakeQa({ asking: { open: true, perMinute: 1 } });
		const target = app(qa);
		expect((await ask(target)).status).toBe(201);

		const res = await ask(target);

		expect(res.status).toBe(429);
		expect(res.body).toEqual({ error: tooManyQaQuestions(1) });
		expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
		expect(calls).toEqual(["askingState", "ask Why?", "askingState"]);
		expect(target.events).toHaveLength(1);
	});

	it("answers the store's refusals, closing or filling as the write found them, and tells nobody", async () => {
		for (const [error, status, message] of [
			[new QaClosedError(), 409, QA_CLOSED],
			[new QaSessionFullError(), 409, QA_SESSION_FULL],
		] as const) {
			const { qa } = fakeQa({ asking: { open: true, perMinute: 30 } });
			qa.ask = async () => {
				throw error;
			};
			const target = app(qa);
			const res = await ask(target);
			expect(res.status, message).toBe(status);
			expect(res.body).toEqual({ error: message });
			expect(target.events).toEqual([]);
		}
	});

	it("gives back the place of an ask the store refuses, so a full session never uses up the student's minute", async () => {
		for (const error of [new QaSessionFullError(), new QaClosedError(), new ParticipantNotFoundError()]) {
			const { qa } = fakeQa({ asking: { open: true, perMinute: 2 } });
			let refusing = true;
			const storing = qa.ask;
			qa.ask = async (askedBy, text) => {
				if (refusing) {
					throw error;
				}
				return storing(askedBy, text);
			};
			const target = app(qa);

			for (let attempt = 0; attempt < 3; attempt++) {
				expect((await ask(target)).status, error.name).not.toBe(429);
			}
			refusing = false;

			expect((await ask(target)).status, error.name).toBe(201);
			expect((await ask(target)).status, error.name).toBe(201);
			expect((await ask(target)).status, error.name).toBe(429);
		}
	});

	it("answers 401 NOT_JOINED and clears the cookie for a participant who is gone, before or during the write", async () => {
		const gone = app(fakeQa({}).qa);
		const before = await ask(gone);
		expect(before.status).toBe(401);
		expect(before.body).toEqual({ error: NOT_JOINED });
		expect(clearsCookie(before)).toBe(true);

		const { qa } = fakeQa({ asking: { open: true, perMinute: 30 } });
		qa.ask = async () => {
			throw new ParticipantNotFoundError();
		};
		const during = await ask(app(qa));
		expect(during.status).toBe(401);
		expect(clearsCookie(during)).toBe(true);
	});

	it("answers 503 to an outage", async () => {
		const target = app(fakeQa({ failWith: new DependencyUnavailableError("postgres") }).qa);
		expect((await ask(target)).status).toBe(503);
		expect(target.events).toEqual([]);
	});
});

describe("DELETE /api/participants/me/qa", () => {
	it("withdraws by id, 204, and tells the instructors", async () => {
		const { qa, calls } = fakeQa();
		const target = app(qa);
		const id = randomUUID();

		const res = await withdraw(target, id);

		expect(res.status, res.text).toBe(204);
		expect(calls).toEqual([`withdraw ${id}`]);
		expect(target.events).toEqual([[claims.sessionId, "qa:withdrawn", { id }]]);
	});

	it("answers the store's refusals and tells nobody", async () => {
		for (const [error, status, body] of [
			[new QaQuestionNotFoundError(), 404, { error: QA_QUESTION_NOT_FOUND }],
			[new QaClosedError(), 409, { error: QA_CLOSED }],
			[new ParticipantNotFoundError(), 401, { error: NOT_JOINED }],
			[new DependencyUnavailableError("postgres"), 503, undefined],
		] as const) {
			const target = app(fakeQa({ failWith: error }).qa);
			const res = await withdraw(target, randomUUID());
			expect(res.status, error.name).toBe(status);
			if (body !== undefined) {
				expect(res.body).toEqual(body);
			}
			expect(target.events).toEqual([]);
		}
	});
});

describe("GET /api/participants/me/qa", () => {
	it("lists the participant's own questions", async () => {
		const target = app(fakeQa({ own: [stored] }).qa);
		const res = await request(target.app).get("/api/participants/me/qa").set("Cookie", cookie);
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ questions: [{ id: stored.id, text: stored.text, askedAt: stored.askedAt }] });
	});

	it("answers 401 NOT_JOINED and clears the cookie for a participant who is gone", async () => {
		const res = await request(app(fakeQa({}).qa).app).get("/api/participants/me/qa").set("Cookie", cookie);
		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: NOT_JOINED });
		expect(clearsCookie(res)).toBe(true);
	});
});
