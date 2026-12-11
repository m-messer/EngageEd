import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
	type PreviewAnswerResponse,
	previewAnswerResponseSchema,
	QUESTION_CLOSED,
	TOO_MANY_PREVIEWS,
	UNREADABLE_ANSWER,
} from "@engageed/shared";
import { createParticipantsRouter, NOT_JOINED, PARTICIPANT_COOKIE_NAME } from "../../../src/routes/participants";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { type ParticipantClaims, signParticipantToken } from "../../../src/services/participant-tokens";
import type { RateLimiter } from "../../../src/services/rate-limit";
import { ParticipantNotFoundError, QuestionClosedError } from "../../../src/services/responses";
import { createMemoryRateLimiter, createTestApp } from "../../support/auth";
import { clearedCookie } from "../../support/participants";
import { type AnswerPreviewService, loadPreviewSeams } from "../../support/previews";

// What the acceptance tests do not show about POST /api/participants/me/preview
// without a database or a checker: how the route validates, authorises, limits
// and maps what the preview service says (ADR-014). The behaviour against
// Postgres, Valkey and the fake checkers is in
// tests/spec/acceptance/parse-preview.live.spec.ts.

const seams = await loadPreviewSeams();

// F14 (ADR-015, criterion A6): the sentence @engageed/shared exports as
// PREVIEW_NOT_SUPPORTED, replacing PREVIEW_NOT_MATHS, written out here.
const PREVIEW_NOT_SUPPORTED = "Answers to this question can't be previewed.";

const TOKEN = { secret: "route-unit-test-participant-secret-0123456789", ttlSeconds: 600 };
const sessionId = randomUUID();
const participantId = randomUUID();
const questionId = randomUUID();
const claims: ParticipantClaims = { participantId, sessionId };
const read: PreviewAnswerResponse = { status: "read", latex: "2\\cdot x" };

/** Answers `outcome`, or throws it when it is an error, and records what it was asked. */
function fakeService(outcome: PreviewAnswerResponse | Error = read) {
	const asked: { claims: ParticipantClaims; questionId: string; latex: string }[] = [];
	const service: AnswerPreviewService = {
		async preview(who, asking, latex) {
			asked.push({ claims: who, questionId: asking, latex });
			if (outcome instanceof Error) {
				throw outcome;
			}
			return outcome;
		},
	};
	return { service, asked };
}

function setUp({
	service = fakeService().service,
	limiter = createMemoryRateLimiter(),
	previewMaxPerParticipant = 100,
}: { service?: AnswerPreviewService; limiter?: RateLimiter; previewMaxPerParticipant?: number } = {}) {
	const router = createParticipantsRouter({
		participants: { join: async () => undefined, current: async () => undefined },
		limiter,
		limits: {
			joinMaxPerIp: 100,
			joinWindowSeconds: 60,
			responseMaxPerParticipant: 100,
			responseWindowSeconds: 60,
			previewMaxPerParticipant,
			previewWindowSeconds: 60,
		},
		participantToken: TOKEN,
		cookie: { secure: false },
		responses: {
			current: async () => ({ question: null, phase: null, answer: null, feedback: null }),
			submit: async () => {
				throw new Error("the preview never stores an answer");
			},
			question: async () => undefined,
			answers: async () => ({ entries: [], groups: [] }),
		},
		resultsQueue: { notify: async () => undefined, version: async () => 0 },
		answerPreviews: service,
	} as Parameters<typeof createParticipantsRouter>[0]);
	const app = createTestApp({ routers: [{ path: "/api/participants", router }] }).app;
	const cookie = `${PARTICIPANT_COOKIE_NAME}=${signParticipantToken(claims, TOKEN)}`;
	const post = (body: unknown = { questionId, latex: "2xy" }) =>
		request(app).post("/api/participants/me/preview").set("Cookie", cookie).send(body as object);
	return { app, cookie, post };
}

describe("POST /api/participants/me/preview", () => {
	it("asks the service about the token's participant, the question and the LaTeX, and answers its outcome", async () => {
		const { service, asked } = fakeService();
		const { post } = setUp({ service });

		const res = await post();

		expect(res.status, res.text).toBe(200);
		expect(previewAnswerResponseSchema.parse(res.body)).toEqual(read);
		expect(asked).toEqual([{ claims, questionId, latex: "2xy" }]);
	});

	it("answers an unreadable or unchecked outcome with 200 as well", async () => {
		const unreadable: PreviewAnswerResponse = { status: "unreadable", reason: UNREADABLE_ANSWER };

		const first = await setUp({ service: fakeService(unreadable).service }).post();
		const second = await setUp({ service: fakeService({ status: "unchecked" }).service }).post();

		expect([first.status, first.body]).toEqual([200, unreadable]);
		expect([second.status, second.body]).toEqual([200, { status: "unchecked" }]);
	});

	it("is never cached by a shared cache", async () => {
		const res = await setUp().post();

		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("trims the LaTeX as the contract does before it reaches the service", async () => {
		const { service, asked } = fakeService();

		await setUp({ service }).post({ questionId, latex: "  2xy \n" });

		expect(asked.map(({ latex }) => latex)).toEqual(["2xy"]);
	});

	describe("without a valid participant token", () => {
		it("answers 401 with no cookie, asking the service nothing", async () => {
			const { service, asked } = fakeService();
			const { app } = setUp({ service });

			const res = await request(app).post("/api/participants/me/preview").send({ questionId, latex: "x" });

			expect(res.status).toBe(401);
			expect(res.body).toEqual({ error: NOT_JOINED });
			expect(asked).toEqual([]);
		});

		it.each(["garbage", "v1.e30.bad"])("answers 401 and clears the cookie for the token %j", async (token) => {
			const { service, asked } = fakeService();
			const { app } = setUp({ service });

			const res = await request(app)
				.post("/api/participants/me/preview")
				.set("Cookie", `${PARTICIPANT_COOKIE_NAME}=${token}`)
				.send({ questionId, latex: "x" });

			expect(res.status).toBe(401);
			expect(res.body).toEqual({ error: NOT_JOINED });
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME)).toBe(true);
			expect(asked).toEqual([]);
		});

		it("answers 401 and clears the cookie when the participant is gone", async () => {
			const { post } = setUp({ service: fakeService(new ParticipantNotFoundError()).service });

			const res = await post();

			expect(res.status).toBe(401);
			expect(res.body).toEqual({ error: NOT_JOINED });
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME)).toBe(true);
		});

		it("checks the token before the body and before counting the attempt", async () => {
			const attempts: unknown[] = [];
			const limiter: RateLimiter = {
				attempt: async (rules) => {
					attempts.push(rules);
					return { allowed: true };
				},
				forgive: async () => undefined,
			};
			const { app } = setUp({ limiter });

			const res = await request(app)
				.post("/api/participants/me/preview")
				.set("Cookie", `${PARTICIPANT_COOKIE_NAME}=garbage`)
				.send({ nonsense: true });

			expect(res.status).toBe(401);
			expect(res.body).toEqual({ error: NOT_JOINED });
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME)).toBe(true);
			expect(attempts).toEqual([]);
		});
	});

	describe("a body that does not fit the contract", () => {
		const bodies: [string, unknown][] = [
			["no body fields", {}],
			["no questionId", { latex: "x" }],
			["no latex", { questionId }],
			["a questionId that is not a UUID", { questionId: "42", latex: "x" }],
			["blank LaTeX", { questionId, latex: "   " }],
			["LaTeX of 501 characters", { questionId, latex: "x".repeat(501) }],
			["LaTeX with a control character", { questionId, latex: "x\u0000" }],
			["LaTeX that is not a string", { questionId, latex: 42 }],
			["an extra field", { questionId, latex: "x", answer: "y" }],
		];

		it.each(bodies)("answers 400 for %s, asking the service nothing and not counting it", async (_name, body) => {
			const { service, asked } = fakeService();
			const { post } = setUp({ service, previewMaxPerParticipant: 1 });

			const refused = await post(body);
			const allowed = await post();

			expect(refused.status, refused.text).toBe(400);
			expect(typeof refused.body.error).toBe("string");
			expect(allowed.status).toBe(200);
			expect(asked).toHaveLength(1);
		});

		it("takes LaTeX of exactly 500 characters", async () => {
			const { service, asked } = fakeService();

			const res = await setUp({ service }).post({ questionId, latex: "x".repeat(500) });

			expect(res.status).toBe(200);
			expect(asked).toHaveLength(1);
		});

		it("answers 415 for a body that is not JSON, and 400 for malformed JSON", async () => {
			const { service, asked } = fakeService();
			const { app, cookie } = setUp({ service });

			const notJson = await request(app)
				.post("/api/participants/me/preview")
				.set("Cookie", cookie)
				.set("Content-Type", "text/plain")
				.send("x");
			const malformed = await request(app)
				.post("/api/participants/me/preview")
				.set("Cookie", cookie)
				.set("Content-Type", "application/json")
				.send("{");

			expect(notJson.status).toBe(415);
			expect(malformed.status).toBe(400);
			expect(asked).toEqual([]);
		});
	});

	describe("what the service refuses", () => {
		it("answers 409 QUESTION_CLOSED when the question is not the open question of a live session", async () => {
			const res = await setUp({ service: fakeService(new QuestionClosedError()).service }).post();

			expect(res.status).toBe(409);
			expect(res.body).toEqual({ error: QUESTION_CLOSED });
		});

		it("answers 400 PREVIEW_NOT_SUPPORTED when the open question's type has no checker", async () => {
			const res = await setUp({ service: fakeService(new seams.PreviewNotSupportedError()).service }).post();

			expect(res.status).toBe(400);
			expect(res.body).toEqual({ error: PREVIEW_NOT_SUPPORTED });
		});

		it("answers 503 when the service finds Valkey or Postgres unavailable", async () => {
			const res = await setUp({ service: fakeService(new DependencyUnavailableError("postgres")).service }).post();

			expect(res.status).toBe(503);
			expect(typeof res.body.error).toBe("string");
		});
	});

	describe("the per-participant limit", () => {
		it("allows previewMaxPerParticipant previews and then answers 429 TOO_MANY_PREVIEWS with Retry-After, asking the service nothing more", async () => {
			const { service, asked } = fakeService();
			const { post } = setUp({ service, previewMaxPerParticipant: 3 });

			const statuses = [];
			for (let index = 0; index < 3; index += 1) {
				statuses.push((await post()).status);
			}
			const refused = await post();

			expect(statuses).toEqual([200, 200, 200]);
			expect(refused.status).toBe(429);
			expect(refused.body).toEqual({ error: TOO_MANY_PREVIEWS });
			expect(Number(refused.headers["retry-after"])).toBeGreaterThanOrEqual(1);
			expect(Number(refused.headers["retry-after"])).toBeLessThanOrEqual(60);
			expect(asked).toHaveLength(3);
		});

		it("counts each participant on its own, under a key of its own prefix", async () => {
			const keys: string[] = [];
			const limiter: RateLimiter = {
				attempt: async (rules) => {
					keys.push(...rules.map(({ key }) => key));
					return { allowed: true };
				},
				forgive: async () => undefined,
			};
			const { post } = setUp({ limiter });

			await post();

			expect(keys).toEqual([`preview:participant:${participantId}`]);
		});

		it("does not use the answers' counter: previews do not use up answers", async () => {
			const limiter = createMemoryRateLimiter();
			const { post } = setUp({ limiter, previewMaxPerParticipant: 1 });

			await post();
			const refused = await post();

			expect(refused.status).toBe(429);
			expect(refused.body.error).not.toBe("You are sending answers too quickly. Wait a moment and try again.");
		});

		it("answers 503 when Valkey is down, asking the service nothing", async () => {
			const { service, asked } = fakeService();
			const limiter: RateLimiter = {
				attempt: async () => {
					throw new DependencyUnavailableError("valkey");
				},
				forgive: async () => undefined,
			};

			const res = await setUp({ service, limiter }).post();

			expect(res.status).toBe(503);
			expect(asked).toEqual([]);
		});
	});
});
