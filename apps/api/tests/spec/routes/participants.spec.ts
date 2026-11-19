import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import type { ParticipantSessionResponse } from "@engageed/shared";
import { createParticipantsRouter } from "../../../src/routes/participants";
import { signParticipantToken, type ParticipantClaims } from "../../../src/services/participant-tokens";
import type { ParticipantStore } from "../../../src/services/participants";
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
		updatedAt: "2026-11-19T20:00:00.000Z",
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
			if (joinCode !== "ABC234") return undefined;
			return { body: body(displayName), created: rejoin?.sessionId !== sessionId };
		},
		async current(claims) {
			return claims.participantId === participantId && claims.sessionId === sessionId ? body("Sam") : undefined;
		},
	};
	return { store, calls };
}

function app(options: { store?: ParticipantStore; joinMaxPerIp?: number } = {}) {
	const router = createParticipantsRouter({
		participants: options.store ?? fakeStore().store,
		limiter: createMemoryRateLimiter(),
		limits: { joinMaxPerIp: options.joinMaxPerIp ?? 100, joinWindowSeconds: 60 },
		participantToken: TOKEN,
		cookie: { secure: false },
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
