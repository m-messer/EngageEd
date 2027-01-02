import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { SHORT_TYPE, shortPlugin } from "@engageed/plugin-sdk/testing";
import { ANSWERS_NOT_TAKEN } from "@engageed/shared";
import { createParticipantsRouter } from "../../../src/routes/participants";
import { signParticipantToken } from "../../../src/services/participant-tokens";
import type { ParticipantStore } from "../../../src/services/participants";
import type { ResponseStore } from "../../../src/services/responses";
import { createMemoryRateLimiter, createTestApp } from "../../support/auth";

// How PUT /api/participants/me/response refuses an answer to a Q&A slot
// (F18): a question of a type whose plugin sets audienceQuestions takes
// questions, not answers. The fake short answer plugin with the flag would
// otherwise take a text answer, so only the flag can refuse it.
const registry = createQuestionRegistry([{ ...shortPlugin, shared: { ...shortPlugin.shared, audienceQuestions: true as const } }]);

const TOKEN = { secret: "route-unit-test-participant-secret-0123456789", ttlSeconds: 600 };
const sessionId = randomUUID();
const participantId = randomUUID();
const questionId = randomUUID();

const participants: ParticipantStore = {
	join: async () => undefined,
	current: async () => undefined,
};

function setUp() {
	const calls: string[] = [];
	const responses: ResponseStore = {
		async current() {
			return { question: null, phase: null, answer: null, feedback: null };
		},
		async submit(_claims, _questionId, sent) {
			calls.push("submit");
			return { answer: sent, updatedAt: "2026-11-27T09:00:00.000Z" };
		},
		question: async () => undefined,
		answers: async () => ({ entries: [], groups: [] }),
	};
	const router = createParticipantsRouter({
		participants,
		// One answer a window: a refused answer must not use it up.
		limiter: createMemoryRateLimiter(),
		limits: { joinMaxPerIp: 100, joinWindowSeconds: 60, responseMaxPerParticipant: 1, responseWindowSeconds: 60, previewMaxPerParticipant: 100, previewWindowSeconds: 60 },
		participantToken: TOKEN,
		cookie: { secure: false },
		responses,
		resultsQueue: {
			async notify() {
				calls.push("notify");
			},
			version: async () => 0,
		},
		evaluateQueue: {
			async enqueue() {
				calls.push("enqueue");
			},
		},
		registry,
	});
	const app = createTestApp({ routers: [{ path: "/api/participants", router }] }).app;
	const cookie = `engageed_participant=${signParticipantToken({ participantId, sessionId }, TOKEN)}`;
	const put = (answer: unknown) => request(app).put("/api/participants/me/response").set("Cookie", cookie).send({ questionId, answer });
	return { put, calls };
}

describe("PUT /api/participants/me/response to a Q&A slot (F18)", () => {
	it("answers 400 ANSWERS_NOT_TAKEN to an answer of a type that collects audience questions, storing, queueing and counting nothing", async () => {
		const { put, calls } = setUp();

		for (const answer of [{ type: SHORT_TYPE, text: "Paris" }, { type: SHORT_TYPE }, { type: SHORT_TYPE, text: "Paris" }]) {
			const res = await put(answer);
			expect(res.status, res.text).toBe(400);
			expect(res.body).toEqual({ error: ANSWERS_NOT_TAKEN });
		}

		expect(calls).toEqual([]);
	});
});
