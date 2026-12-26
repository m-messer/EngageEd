import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import { z } from "zod";
import { errorResponseSchema, PARTICIPANT_SOCKET_ERRORS, submitResponseRequestSchema, UNKNOWN_ANSWER_TYPE } from "@engageed/shared";
import { MCQ_MAX_OPTIONS, mcqAnswerSchema } from "@engageed/plugin-mcq";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createMemoryRateLimiter, createTestApp, TEST_COOKIE } from "../../support/auth";
import {
	clearedCookie,
	loadParticipantSeams,
	mintToken,
	PARTICIPANT_COOKIE_NAME,
	type ParticipantSeams,
	setCookieLine,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import {
	loadResponseSeams,
	responseSeamProblems,
	type ResponseSeams,
	type ResultsQueue,
	TEST_RESPONSE_LIMITS,
} from "../../support/responses";
import { closedPort } from "../../support/services";

// Acceptance tests for F8 "responses" (API, criteria 1, 4 and 6) that need no
// services: the two new participant routes refuse a missing or bad token
// without a database lookup, answer 415 and 400 before anything else, and
// 503 when Postgres is down. Everything against a real database, including
// the results route, is in responses.live.spec.ts; the race of criterion 3 is
// in tests/spec/services/responses.live.spec.ts.

let participantSeams: ParticipantSeams;
let responseSeams: ResponseSeams;
let postgres: Postgres;

beforeAll(async () => {
	participantSeams = await loadParticipantSeams();
	responseSeams = await loadResponseSeams();
	postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
});

afterAll(async () => {
	await postgres?.close();
});

/** A results queue that records what it is told, so a test can prove a refused answer queued nothing. */
function recordingResultsQueue() {
	const notified: [string, string][] = [];
	const queue: ResultsQueue & { notified: typeof notified } = {
		notified,
		async notify(sessionId, questionId) {
			notified.push([sessionId, questionId]);
		},
		async version() {
			return 0;
		},
	};
	return queue;
}

/** The participants router over a Postgres that refuses connections. */
function appOverUnreachablePostgres() {
	const resultsQueue = recordingResultsQueue();
	const router = participantSeams.createParticipantsRouter({
		participants: participantSeams.createParticipantStore(postgres.db),
		limiter: createMemoryRateLimiter(),
		limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300, ...TEST_RESPONSE_LIMITS },
		participantToken: TEST_PARTICIPANT_TOKEN,
		cookie: TEST_COOKIE,
		responses: responseSeams.createResponseStore(postgres.db),
		resultsQueue,
	});
	const test = createTestApp({ routers: [{ path: "/api/participants", router }] });
	return { ...test, resultsQueue };
}

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const payload = (overrides: Partial<{ p: string; s: string; e: number }> = {}) => ({
	p: randomUUID(),
	s: randomUUID(),
	e: nowSeconds() + 3600,
	...overrides,
});
/** A validly signed token for a participant that does not exist (nothing answers to look it up). */
const signedCookie = () => `${PARTICIPANT_COOKIE_NAME}=${mintToken(payload(), TEST_PARTICIPANT_TOKEN.secret)}`;

const VALID_ANSWER = { questionId: randomUUID(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [randomUUID()] } };

const question = (app: Parameters<typeof request>[0], cookie?: string) => {
	const req = request(app).get("/api/participants/me/question");
	return cookie ? req.set("Cookie", cookie) : req;
};
const respond = (app: Parameters<typeof request>[0], body: unknown, cookie?: string) => {
	const req = request(app).put("/api/participants/me/response");
	return (cookie ? req.set("Cookie", cookie) : req).send(body as object);
};

describe("F8 seams", () => {
	it("load: services/responses and services/results-queue export what tests/support/responses.ts documents", () => {
		expect(responseSeamProblems()).toEqual([]);
	});
});

describe("criterion 1 and 4: the participant routes without a token that verifies", () => {
	it("answers GET /me/question 401 with the participant routes' sentence when there is no token", async () => {
		const { app } = appOverUnreachablePostgres();

		expectJsonError(await question(app), 401, PARTICIPANT_SOCKET_ERRORS.notJoined);
	});

	it("answers PUT /me/response 401 with the participant routes' sentence when there is no token, and queues nothing", async () => {
		const { app, resultsQueue } = appOverUnreachablePostgres();

		expectJsonError(await respond(app, VALID_ANSWER), 401, PARTICIPANT_SOCKET_ERRORS.notJoined);
		expect(resultsQueue.notified).toEqual([]);
	});

	const secret = TEST_PARTICIPANT_TOKEN.secret;
	const good = mintToken(payload(), secret);
	const [, goodBody, goodSignature] = good.split(".");
	const otherBody = mintToken(payload(), secret).split(".")[1];
	const refused: [string, string][] = [
		["garbage", "not-a-token"],
		["a payload swapped under the signature (tampered)", `v1.${otherBody}.${goodSignature}`],
		["a signature by another secret", mintToken(payload(), `${secret}-but-another-one`)],
		["an expired token", mintToken(payload({ e: nowSeconds() - 1 }), secret)],
		["a signed payload whose participant is not a UUID", mintToken(payload({ p: "1 or 1=1" }), secret)],
		["another version", `v2.${goodBody}.${goodSignature}`],
	];

	it.each(refused)("answers both routes 401 and clears the cookie for %s, without looking anyone up", async (_, token) => {
		// Postgres is unreachable: a lookup would answer 503, not 401.
		const { app, resultsQueue } = appOverUnreachablePostgres();
		const cookie = `${PARTICIPANT_COOKIE_NAME}=${token}`;

		for (const res of [await question(app, cookie), await respond(app, VALID_ANSWER, cookie)]) {
			expectJsonError(res, 401, PARTICIPANT_SOCKET_ERRORS.notJoined);
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME), String(res.headers["set-cookie"])).toBe(true);
		}
		expect(resultsQueue.notified).toEqual([]);
	});

	it("does not treat an instructor's session cookie as a participant token", async () => {
		const { app } = appOverUnreachablePostgres();

		const res = await question(app, `engageed_session=${good}`);

		expectJsonError(res, 401, PARTICIPANT_SOCKET_ERRORS.notJoined);
	});
});

describe("criterion 4: PUT /me/response with a body that is not an answer", () => {
	it("answers 415 to a body that is not JSON, with or without a token, and sets no cookie", async () => {
		const { app } = appOverUnreachablePostgres();

		for (const cookie of [undefined, signedCookie()]) {
			for (const send of [
				(req: request.Test) => req.type("form").send({ questionId: VALID_ANSWER.questionId }),
				(req: request.Test) => req.set("Content-Type", "text/plain").send(JSON.stringify(VALID_ANSWER)),
				(req: request.Test) => req,
			]) {
				const req = request(app).put("/api/participants/me/response");
				const res = await send(cookie ? req.set("Cookie", cookie) : req);
				expectJsonError(res, 415);
				expect(setCookieLine(res, PARTICIPANT_COOKIE_NAME)).toBeUndefined();
			}
		}
	});

	it("answers 400 to malformed JSON", async () => {
		const { app } = appOverUnreachablePostgres();

		const res = await request(app)
			.put("/api/participants/me/response")
			.set("Cookie", signedCookie())
			.set("Content-Type", "application/json")
			.send('{"questionId":');

		expectJsonError(res, 400);
	});

	const option = randomUUID();
	const invalid: [string, unknown][] = [
		["an answer of a type no question has", { questionId: randomUUID(), answer: { type: "text", text: "a vector" } }],
		["an answer with no type", { questionId: randomUUID(), answer: { optionIds: [option] } }],
		["an empty selection", { questionId: randomUUID(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [] } }],
		["no selection at all", { questionId: randomUUID(), answer: { type: "io.github.m-messer.engageed.mcq" } }],
		["the same option twice", { questionId: randomUUID(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [option, option] } }],
		[
			"the same option twice in another letter case",
			{ questionId: randomUUID(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [option, option.toUpperCase()] } },
		],
		[
			"more options than any question has",
			{
				questionId: randomUUID(),
				answer: { type: "io.github.m-messer.engageed.mcq", optionIds: Array.from({ length: MCQ_MAX_OPTIONS + 1 }, () => randomUUID()) },
			},
		],
		["an option id that is not a UUID", { questionId: randomUUID(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: ["1 or 1=1"] } }],
		["a selection that is not a list", { questionId: randomUUID(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: option } }],
		["an unknown field in the answer", { questionId: randomUUID(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [option], score: 1 } }],
		["no answer", { questionId: randomUUID() }],
		["no question id", { answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [option] } }],
		["a question id that is not a UUID", { questionId: "abc", answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [option] } }],
		["an unknown field", { ...VALID_ANSWER, participantId: randomUUID() }],
	];

	it.each(invalid)(
		"answers 400 { error } with the contract's message for %s, before looking anything up, and queues nothing",
		async (_, body) => {
			// Postgres is unreachable: a lookup would answer 503, not 400.
			const { app, resultsQueue } = appOverUnreachablePostgres();

			const res = await respond(app, body, signedCookie());

			expectJsonError(res, 400);
			// The shared request schema is an envelope (ADR-015): what it accepts,
			// the MCQ plugin's answer schema refuses, and an answer of a type no
			// question has is "Unknown answer type.".
			const envelope = submitResponseRequestSchema.safeParse(body);
			if (envelope.success && envelope.data.answer.type !== "io.github.m-messer.engageed.mcq") {
				expect(res.body.error).toBe(UNKNOWN_ANSWER_TYPE);
			} else {
				const parsed = envelope.success
					? z.object({ questionId: z.string(), answer: mcqAnswerSchema }).strict().safeParse(body)
					: envelope;
				expect(parsed.success).toBe(false);
				expect(parsed.error?.issues.map((issue) => issue.message)).toContain(res.body.error);
			}
			expect(resultsQueue.notified).toEqual([]);
		},
	);

	it("answers 400 { error } to a JSON body that is not an object", async () => {
		const { app } = appOverUnreachablePostgres();

		for (const body of ["[]", "null", '"io.github.m-messer.engageed.mcq"', "42"]) {
			const res = await request(app)
				.put("/api/participants/me/response")
				.set("Cookie", signedCookie())
				.set("Content-Type", "application/json")
				.send(body);
			expectJsonError(res, 400);
		}
	});
});

describe("a Postgres outage", () => {
	it("answers 503 { error } to GET /me/question with a validly signed token, since the participant must still be looked up", async () => {
		const { app } = appOverUnreachablePostgres();

		expectJsonError(await question(app, signedCookie()), 503);
	});

	it("answers 503 { error } to a valid answer, and queues nothing", async () => {
		const { app, resultsQueue } = appOverUnreachablePostgres();

		expectJsonError(await respond(app, VALID_ANSWER, signedCookie()), 503);
		expect(resultsQueue.notified).toEqual([]);
	});
});
