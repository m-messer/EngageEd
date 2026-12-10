import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Answer } from "@engageed/shared";
import { createParticipantsRouter } from "../../../src/routes/participants";
import { DependencyUnavailableError } from "../../../src/services/errors";
import type { EvaluateQueue } from "../../../src/services/evaluate-queue";
import { signParticipantToken } from "../../../src/services/participant-tokens";
import type { ParticipantStore } from "../../../src/services/participants";
import type { ResponseStore } from "../../../src/services/responses";
import { createMemoryRateLimiter, createTestApp } from "../../support/auth";

// How PUT /api/participants/me/response queues the check of an answer to a
// checked type (ADR-013). No checked type can be answered yet, so multiple
// choice stands in for one here: its module is marked checked.
vi.mock("../../../src/question-types", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../../src/question-types")>();
	return { ...original, questionTypes: { ...original.questionTypes, mcq: { ...original.questionTypes.mcq, checked: true } } };
});

const TOKEN = { secret: "route-unit-test-participant-secret-0123456789", ttlSeconds: 600 };
const sessionId = randomUUID();
const participantId = randomUUID();
const questionId = randomUUID();
const responseId = randomUUID();
const answer: Answer = { type: "mcq", optionIds: [randomUUID()] };

const participants: ParticipantStore = {
	join: async () => undefined,
	current: async () => undefined,
};

/** Stores every answer as the response `responseId`, one revision higher each time. */
function fakeResponses(): ResponseStore {
	let revision = 0;
	return {
		async current() {
			return { question: null, phase: null, answer: null, feedback: null };
		},
		async submit(_claims, _questionId, sent) {
			revision += 1;
			return { answer: sent, updatedAt: "2026-11-27T09:00:00.000Z", responseId, revision };
		},
		question: async () => undefined,
		answers: async () => ({ entries: [], groups: [] }),
	};
}

function setUp({ evaluateFailing = false, withoutEvaluateQueue = false } = {}) {
	const order: string[] = [];
	const enqueued: unknown[] = [];
	const evaluateQueue: EvaluateQueue = {
		async enqueue(job) {
			if (evaluateFailing) {
				throw new DependencyUnavailableError("valkey");
			}
			order.push("enqueue");
			enqueued.push(job);
		},
	};
	const router = createParticipantsRouter({
		participants,
		limiter: createMemoryRateLimiter(),
		limits: { joinMaxPerIp: 100, joinWindowSeconds: 60, responseMaxPerParticipant: 100, responseWindowSeconds: 60, previewMaxPerParticipant: 100, previewWindowSeconds: 60 },
		participantToken: TOKEN,
		cookie: { secure: false },
		responses: fakeResponses(),
		resultsQueue: {
			async notify() {
				order.push("notify");
			},
			version: async () => 0,
		},
		evaluateQueue: withoutEvaluateQueue ? undefined : evaluateQueue,
	});
	const app = createTestApp({ routers: [{ path: "/api/participants", router }] }).app;
	const cookie = `engageed_participant=${signParticipantToken({ participantId, sessionId }, TOKEN)}`;
	const put = () => request(app).put("/api/participants/me/response").set("Cookie", cookie).send({ questionId, answer });
	return { put, order, enqueued };
}

describe("PUT /api/participants/me/response for a checked type", () => {
	it("queues a check of the stored response at the revision it stored, after the tally", async () => {
		const { put, order, enqueued } = setUp();

		const first = await put();
		const second = await put();

		expect([first.status, second.status]).toEqual([200, 200]);
		expect(order).toEqual(["notify", "enqueue", "notify", "enqueue"]);
		expect(enqueued).toEqual([
			{ sessionId, questionId, responseId, revision: 1 },
			{ sessionId, questionId, responseId, revision: 2 },
		]);
	});

	it("answers with the stored answer only, never the response's id or revision", async () => {
		const { put } = setUp();

		const res = await put();

		expect(res.body).toEqual({ answer, updatedAt: "2026-11-27T09:00:00.000Z" });
	});

	it("answers 503 when the evaluate queue is down, after the answer was stored and its tally queued", async () => {
		const { put, order } = setUp({ evaluateFailing: true });

		const res = await put();

		expect(res.status, res.text).toBe(503);
		expect(order).toEqual(["notify"]);
	});

	it("fails as a server error, rather than leaving the answer unchecked, when it was given no evaluate queue", async () => {
		const { put, order } = setUp({ withoutEvaluateQueue: true });

		const res = await put();

		expect(res.status).toBe(500);
		expect(order).toEqual(["notify"]);
	});
});
