import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { ParticipantSessionResponse } from "@engageed/shared";
import { createParticipantsRouter } from "../../../src/routes/participants";
import { createPresentersRouter } from "../../../src/routes/presenters";
import type { ParticipantStore } from "../../../src/services/participants";
import type { PresenterScreenService } from "../../../src/services/presenter-screen";
import type { PresenterStore } from "../../../src/services/presenters";
import type { RateLimiter } from "../../../src/services/rate-limit";
import type { ResponseStore } from "../../../src/services/responses";
import { createMemoryRateLimiter, createTestApp } from "../../support/auth";

// What the acceptance tests do not show about the presenters router without
// a database. The behaviour against Postgres and Valkey is in
// tests/spec/acceptance/presenter-pairing.live.spec.ts.

const TOKEN = { secret: "route-unit-test-participant-secret-0123456789", ttlSeconds: 600 };
const GOOD_CODE = "ABCD2345";
const KEY_PREFIX = "engageed:ratelimit:";

/** Pairs GOOD_CODE, any number of times, and records what each pairing was asked. */
function fakePresenters() {
	const calls: { code: string }[] = [];
	const sessionId = randomUUID();
	const presenters: PresenterStore = {
		createCode: async () => {
			throw new Error("not used here");
		},
		async pair(code) {
			calls.push({ code });
			return code === GOOD_CODE ? { presenterId: randomUUID(), sessionId } : undefined;
		},
	};
	return { presenters, calls };
}

const unusedScreens: PresenterScreenService = {
	screen: async () => undefined,
};

/** Knows one live session, ABC234. */
const participants: ParticipantStore = {
	async join(joinCode, displayName) {
		if (joinCode !== "ABC234") {
			return undefined;
		}
		const body: ParticipantSessionResponse = {
			participant: { id: randomUUID(), displayName },
			session: {
				sessionId: randomUUID(),
				status: "live",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				resultsShown: false,
				updatedAt: "2026-11-19T20:00:00.000Z",
				joinCode: "ABC234",
				collectionTitle: "Week 7",
			},
		};
		return { body, created: true };
	},
	current: async () => undefined,
};

const unusedResponses: ResponseStore = {
	current: async () => ({ question: null, phase: null, answer: null, feedback: null }),
	submit: async () => {
		throw new Error("not used here");
	},
	question: async () => undefined,
	answers: async () => ({ entries: [], groups: [] }),
};

/** The presenters and participants routers, as src/index.ts mounts them: one limiter, one prefix. */
function app(options: { joinMaxPerIp?: number; limiter?: RateLimiter; presenters?: PresenterStore } = {}) {
	const limiter = options.limiter ?? createMemoryRateLimiter();
	const joinMaxPerIp = options.joinMaxPerIp ?? 100;
	const presentersRouter = createPresentersRouter({
		presenters: options.presenters ?? fakePresenters().presenters,
		screens: unusedScreens,
		limiter,
		limits: { joinMaxPerIp, joinWindowSeconds: 60 },
		participantToken: TOKEN,
		cookie: { secure: false },
		keyPrefix: KEY_PREFIX,
	});
	const participantsRouter = createParticipantsRouter({
		participants,
		limiter,
		limits: {
			joinMaxPerIp,
			joinWindowSeconds: 60,
			responseMaxPerParticipant: 100,
			responseWindowSeconds: 60,
			previewMaxPerParticipant: 100,
			previewWindowSeconds: 60,
		},
		participantToken: TOKEN,
		cookie: { secure: false },
		keyPrefix: KEY_PREFIX,
		responses: unusedResponses,
		resultsQueue: { notify: async () => {}, version: async () => 0 },
		evaluateQueue: { enqueue: async () => {} },
	});
	return createTestApp({
		trustProxy: 1,
		routers: [
			{ path: "/api/presenters", router: presentersRouter },
			{ path: "/api/participants", router: participantsRouter },
		],
	}).app;
}

const join = (test: ReturnType<typeof app>, address: string) =>
	request(test).post("/api/participants").set("X-Forwarded-For", address).send({ joinCode: "ABC234", displayName: "Sam" });
const pair = (test: ReturnType<typeof app>, address: string) =>
	request(test).post("/api/presenters").set("X-Forwarded-For", address).send({ code: GOOD_CODE });

describe("POST /api/presenters and the join limit", () => {
	it("counts pairings on the join route's counter: two joins, then two pairings, refuses the second pairing", async () => {
		const test = app({ joinMaxPerIp: 3 });

		expect((await join(test, "198.51.100.40")).status).toBe(201);
		expect((await join(test, "198.51.100.40")).status).toBe(201);
		expect((await pair(test, "198.51.100.40")).status).toBe(204);
		const refused = await pair(test, "198.51.100.40");

		expect(refused.status, refused.text).toBe(429);
		expect(Number(refused.headers["retry-after"])).toBeGreaterThanOrEqual(1);
	});

	it("counts joins on the same counter: two pairings, then two joins, refuses the second join", async () => {
		const test = app({ joinMaxPerIp: 3 });

		expect((await pair(test, "198.51.100.41")).status).toBe(204);
		expect((await pair(test, "198.51.100.41")).status).toBe(204);
		expect((await join(test, "198.51.100.41")).status).toBe(201);
		const refused = await join(test, "198.51.100.41");

		expect(refused.status, refused.text).toBe(429);
	});

	it("does not count a malformed body, nor reach the store past the limit", async () => {
		const { presenters, calls } = fakePresenters();
		const test = app({ joinMaxPerIp: 1, presenters });

		const malformed = await request(test).post("/api/presenters").set("X-Forwarded-For", "198.51.100.42").send({ code: "ABC" });
		expect(malformed.status).toBe(400);
		expect((await pair(test, "198.51.100.42")).status).toBe(204);
		expect((await pair(test, "198.51.100.42")).status).toBe(429);

		expect(calls).toHaveLength(1);
	});
});
