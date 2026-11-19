import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import { DISPLAY_NAME_MAX_LENGTH, errorResponseSchema, joinSessionRequestSchema } from "@engageed/shared";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import type { RateLimiter } from "../../../src/services/rate-limit";
import { createMemoryRateLimiter, createTestApp, TEST_COOKIE } from "../../support/auth";
import {
	clearedCookie,
	loadParticipantSeams,
	mintToken,
	PARTICIPANT_COOKIE_NAME,
	participantSeamProblems,
	participantToken,
	type ParticipantSeams,
	setCookieLine,
	signRawPayload,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import { closedPort } from "../../support/services";

// Acceptance tests for F7 "student join" (API, rules 1-9) that need no
// services: the seams load, the two public routes validate before anything
// else, a token that does not verify is refused without a database lookup,
// the per-address limit, and outages. The behaviour against a real database
// is in student-join.live.spec.ts.

let seams: ParticipantSeams;
let postgres: Postgres;

beforeAll(async () => {
	seams = await loadParticipantSeams();
	postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
});

afterAll(async () => {
	await postgres?.close();
});

type Options = { limiter?: RateLimiter; joinMaxPerIp?: number; joinWindowSeconds?: number; trustProxy?: number };

/** The participants router over a Postgres that refuses connections. */
function appOverUnreachablePostgres(options: Options = {}) {
	const memory = createMemoryRateLimiter();
	const limiter = options.limiter ?? memory;
	const router = seams.createParticipantsRouter({
		participants: seams.createParticipantStore(postgres.db),
		limiter,
		limits: { joinMaxPerIp: options.joinMaxPerIp ?? 1000, joinWindowSeconds: options.joinWindowSeconds ?? 300 },
		participantToken: TEST_PARTICIPANT_TOKEN,
		cookie: TEST_COOKIE,
	});
	const test = createTestApp({ routers: [{ path: "/api/participants", router }], trustProxy: options.trustProxy });
	return { ...test, limiter: memory };
}

const VALID_JOIN = { joinCode: "ABC234", displayName: "Sam" };

function expectJsonError(res: Response, status: number) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const payload = (overrides: Partial<{ p: string; s: string; e: number }> = {}) => ({
	p: randomUUID(),
	s: randomUUID(),
	e: nowSeconds() + 3600,
	...overrides,
});

describe("F7 seams", () => {
	it("load: services/participants and routes/participants export what tests/support/participants.ts documents", () => {
		expect(participantSeamProblems()).toEqual([]);
	});
});

describe("rule 2: joining with a body that fails the contract", () => {
	const invalid: [string, unknown][] = [
		["no join code", { displayName: "Sam" }],
		["an empty join code", { joinCode: "   ", displayName: "Sam" }],
		["a join code too short", { joinCode: "ABC23", displayName: "Sam" }],
		["a join code too long", { joinCode: "ABC2345", displayName: "Sam" }],
		["a join code with a letter outside the alphabet (O)", { joinCode: "ABCD2O", displayName: "Sam" }],
		["a join code that is not a string", { joinCode: 123456, displayName: "Sam" }],
		["no display name", { joinCode: "ABC234" }],
		["a blank display name", { joinCode: "ABC234", displayName: "   " }],
		["a display name too long", { joinCode: "ABC234", displayName: "x".repeat(DISPLAY_NAME_MAX_LENGTH + 1) }],
		["a display name with a line break", { joinCode: "ABC234", displayName: "Sam\nSmith" }],
		["a display name with a text-direction control", { joinCode: "ABC234", displayName: "Sam\u202E" }],
		["an unknown field", { ...VALID_JOIN, sessionId: randomUUID() }],
	];

	it.each(invalid)("answers 400 { error } with the contract's message for %s, and sets no cookie", async (_, body) => {
		const { app } = appOverUnreachablePostgres();

		const res = await request(app).post("/api/participants").send(body as object);

		expectJsonError(res, 400);
		const parsed = joinSessionRequestSchema.safeParse(body);
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues.map((issue) => issue.message)).toContain(res.body.error);
		expect(setCookieLine(res, PARTICIPANT_COOKIE_NAME)).toBeUndefined();
	});

	it("answers 400 { error } to a JSON body that is not an object", async () => {
		const { app } = appOverUnreachablePostgres();

		for (const body of ["[]", "null", '"ABC234"', "42"]) {
			const res = await request(app).post("/api/participants").set("Content-Type", "application/json").send(body);
			expectJsonError(res, 400);
		}
	});

	it("answers 400 to malformed JSON and 415 to a body that is not JSON, without signing in", async () => {
		const { app } = appOverUnreachablePostgres();

		const malformed = await request(app)
			.post("/api/participants")
			.set("Content-Type", "application/json")
			.send('{"joinCode":');
		expectJsonError(malformed, 400);
		for (const send of [
			(req: request.Test) => req.type("form").send(VALID_JOIN),
			(req: request.Test) => req.set("Content-Type", "text/plain").send(JSON.stringify(VALID_JOIN)),
			(req: request.Test) => req,
		]) {
			const res = await send(request(app).post("/api/participants"));
			expectJsonError(res, 415);
			expect(setCookieLine(res, PARTICIPANT_COOKIE_NAME)).toBeUndefined();
		}
	});
});

describe("rule 4: joins are rate limited per client address", () => {
	it("answers 429 { error } with Retry-After once an address has made JOIN_MAX_PER_IP joins in the window", async () => {
		const { app, limiter } = appOverUnreachablePostgres({ joinMaxPerIp: 2, joinWindowSeconds: 300 });

		// Postgres is down, so the allowed joins fail; they still count.
		for (let i = 0; i < 2; i++) {
			const res = await request(app).post("/api/participants").send(VALID_JOIN);
			expect(res.status, res.text).not.toBe(429);
		}
		const limited = await request(app).post("/api/participants").send(VALID_JOIN);

		expectJsonError(limited, 429);
		const retryAfter = Number(limited.headers["retry-after"]);
		expect(Number.isInteger(retryAfter), String(limited.headers["retry-after"])).toBe(true);
		expect(retryAfter).toBeGreaterThanOrEqual(1);
		expect(retryAfter).toBeLessThanOrEqual(300);
		expect(setCookieLine(limited, PARTICIPANT_COOKIE_NAME)).toBeUndefined();
		// Counted under the contract's key, never the sign-in limit's.
		expect(limiter.keys().length).toBeGreaterThan(0);
		for (const key of limiter.keys()) {
			expect(key.startsWith("join:ip:"), key).toBe(true);
		}
	});

	it("counts each client address on its own", async () => {
		const { app } = appOverUnreachablePostgres({ joinMaxPerIp: 1, trustProxy: 1 });
		const from = (ip: string) => request(app).post("/api/participants").set("X-Forwarded-For", ip).send(VALID_JOIN);

		expect((await from("203.0.113.7")).status).not.toBe(429);
		expectJsonError(await from("203.0.113.7"), 429);
		expect((await from("203.0.113.8")).status).not.toBe(429);
	});

	it("answers 503 { error } when Valkey is unreachable, and sets no cookie", async () => {
		const down: RateLimiter = {
			attempt: () => Promise.reject(new DependencyUnavailableError("valkey", new Error("connect ECONNREFUSED"))),
			forgive: () => Promise.reject(new DependencyUnavailableError("valkey", new Error("connect ECONNREFUSED"))),
		};
		const { app } = appOverUnreachablePostgres({ limiter: down });

		const res = await request(app).post("/api/participants").send(VALID_JOIN);

		expectJsonError(res, 503);
		expect(setCookieLine(res, PARTICIPANT_COOKIE_NAME)).toBeUndefined();
	});
});

describe("a Postgres outage", () => {
	it("answers 503 { error } to a valid join, and sets no cookie", async () => {
		const { app } = appOverUnreachablePostgres();

		const res = await request(app).post("/api/participants").send(VALID_JOIN);

		expectJsonError(res, 503);
		expect(setCookieLine(res, PARTICIPANT_COOKIE_NAME)).toBeUndefined();
	});

	it("answers 503 { error } to GET /me with a validly signed token, since the participant must still be looked up", async () => {
		const { app } = appOverUnreachablePostgres();
		const token = mintToken(payload(), TEST_PARTICIPANT_TOKEN.secret);

		const res = await request(app).get("/api/participants/me").set("Cookie", `${PARTICIPANT_COOKIE_NAME}=${token}`);

		expectJsonError(res, 503);
	});
});

describe("rule 7: GET /api/participants/me without a token that verifies", () => {
	it("answers 401 { error } with no participant cookie", async () => {
		const { app } = appOverUnreachablePostgres();

		const res = await request(app).get("/api/participants/me");

		expectJsonError(res, 401);
	});

	const secret = TEST_PARTICIPANT_TOKEN.secret;
	const good = mintToken(payload(), secret);
	const [, goodBody, goodSignature] = good.split(".");
	const otherBody = mintToken(payload(), secret).split(".")[1];
	const refused: [string, string][] = [
		["an empty value", ""],
		["garbage", "not-a-token"],
		["only two parts", `v1.${goodBody}`],
		["four parts", `${good}.extra`],
		["another version", `v2.${goodBody}.${goodSignature}`],
		["a payload swapped under the signature (tampered)", `v1.${otherBody}.${goodSignature}`],
		["a truncated signature", `v1.${goodBody}.${goodSignature.slice(0, -2)}`],
		["a signature by another secret", mintToken(payload(), `${secret}-but-another-one`)],
		["an expired token", mintToken(payload({ e: nowSeconds() - 1 }), secret)],
		["a signed payload that is not JSON", signRawPayload("not json", secret)],
		["a signed payload whose participant is not a UUID", mintToken(payload({ p: "1 or 1=1" }), secret)],
		["a signed payload missing its expiry", mintToken({ p: randomUUID(), s: randomUUID() }, secret)],
		["a signed payload that is not an object", mintToken([randomUUID(), randomUUID()] as never, secret)],
	];

	it.each(refused)("answers 401 { error } and clears the cookie for %s, without looking anyone up", async (_, token) => {
		// Postgres is unreachable: a lookup would answer 503, not 401.
		const { app } = appOverUnreachablePostgres();

		const res = await request(app).get("/api/participants/me").set("Cookie", `${PARTICIPANT_COOKIE_NAME}=${token}`);

		expectJsonError(res, 401);
		if (token !== "") {
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME), String(res.headers["set-cookie"])).toBe(true);
		}
	});
});
