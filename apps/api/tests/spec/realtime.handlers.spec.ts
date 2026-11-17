import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionState } from "@engageed/shared";
import { createRealtime, type RealtimeOptions } from "../../src/realtime";
import type { AuthService } from "../../src/services/auth";
import { describeErrorForLog } from "../../src/middleware/errors";
import { DependencyUnavailableError } from "../../src/services/errors";
import type { LiveSessionStore } from "../../src/services/live-sessions";
import { TEST_COOKIE, unusedAuth } from "../support/auth";
import { client, connectResult, listen, type Replica, watcher, type Watcher } from "../support/live-sessions";

// Unit tests of the Socket.IO handlers in src/realtime.ts on one process (the
// in-memory adapter), with stand-ins for sign-in and the session store. The
// behaviour against live Postgres and Valkey is in realtime.live.spec.ts.

const SERVICE_UNAVAILABLE = "The service is unavailable. Try again shortly.";
const SOMETHING_WENT_WRONG = "Something went wrong.";
const COOKIE = `engageed_session=${"A".repeat(43)}`;
const INSTRUCTOR = { id: randomUUID(), email: "ada@example.org", displayName: "Ada" };

const servers: Replica[] = [];
const watchers: Watcher[] = [];

afterEach(async () => {
	for (const w of watchers.splice(0)) {
		w.close();
	}
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** Signs in every connection that carries COOKIE. */
const signedIn: AuthService = {
	...unusedAuth,
	authenticate: async () => ({ user: INSTRUCTOR, expiresInSeconds: 600 }),
};

function liveState(sessionId: string, updatedAt = "2026-11-17T20:00:00.000Z"): SessionState {
	return { sessionId, status: "live", currentQuestionId: null, updatedAt };
}

/** A store whose `state` answers the given state for every session. */
function storeAnswering(state: (sessionId: string) => Promise<SessionState | undefined>): LiveSessionStore {
	return { state: (_ownerId: string, sessionId: string) => state(sessionId) } as unknown as LiveSessionStore;
}

async function serve(options: Partial<RealtimeOptions> = {}) {
	const realtime = createRealtime({
		auth: signedIn,
		cookie: TEST_COOKIE,
		sessions: storeAnswering(async (sessionId) => liveState(sessionId)),
		log: () => undefined,
		...options,
	});
	const server = await listen(express(), realtime);
	servers.push(server);
	return server;
}

async function watching(server: Replica, cookie = COOKIE) {
	const w = await watcher(server.url, { cookie });
	watchers.push(w);
	return w;
}

describe("sessionChanged", () => {
	it("sends watchers the state's four contract fields, updatedAt included, and nothing else", async () => {
		const server = await serve();
		const sessionId = randomUUID();
		const w = await watching(server);
		expect((await w.watch(sessionId)).ok).toBe(true);

		const next = w.nextState();
		server.realtime.sessionChanged({
			...liveState(sessionId, "2026-11-17T20:00:01.234Z"),
			currentQuestionId: sessionId,
			instructorId: INSTRUCTOR.id,
		} as SessionState);

		expect(await next).toEqual({
			sessionId,
			status: "live",
			currentQuestionId: sessionId,
			updatedAt: "2026-11-17T20:00:01.234Z",
		});
	});
});

describe("when a dependency is unavailable", () => {
	it("refuses the handshake with the service-unavailable sentence when signing in fails that way", async () => {
		const server = await serve({
			auth: { ...unusedAuth, authenticate: () => Promise.reject(new DependencyUnavailableError("redis")) },
		});
		const socket = client(server.url, { cookie: COOKIE });
		try {
			expect(await connectResult(socket)).toEqual({ connected: false, error: SERVICE_UNAVAILABLE });
		} finally {
			socket.close();
		}
	});

	it("acks session:watch with the service-unavailable sentence when reading the state fails that way", async () => {
		const server = await serve({
			sessions: storeAnswering(() => Promise.reject(new DependencyUnavailableError("postgres"))),
		});
		const w = await watching(server);

		expect(await w.watch(randomUUID())).toEqual({ ok: false, error: SERVICE_UNAVAILABLE });
	});
});

describe("when something unexpected fails", () => {
	/** An error whose message must not reach the client, and whose query must not reach the log. */
	function unexpected() {
		return Object.assign(new Error("Failed query: select secret"), { params: ["ada@example.org"] });
	}

	it("refuses the handshake with a generic sentence and logs the error scrubbed", async () => {
		const error = unexpected();
		const logged: string[] = [];
		const server = await serve({
			auth: { ...unusedAuth, authenticate: () => Promise.reject(error) },
			log: (message) => logged.push(message),
		});
		const socket = client(server.url, { cookie: COOKIE });
		try {
			expect(await connectResult(socket)).toEqual({ connected: false, error: SOMETHING_WENT_WRONG });
		} finally {
			socket.close();
		}
		expect(logged).toEqual([`socket.io handshake: ${describeErrorForLog(error)}`]);
		expect(logged.join("\n")).not.toMatch(/secret|ada@example/);
	});

	it("acks session:watch with a generic sentence and logs the error scrubbed", async () => {
		const error = unexpected();
		const logged: string[] = [];
		const server = await serve({
			sessions: storeAnswering(() => Promise.reject(error)),
			log: (message) => logged.push(message),
		});
		const w = await watching(server);

		expect(await w.watch(randomUUID())).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
		expect(logged).toEqual([`socket.io session:watch: ${describeErrorForLog(error)}`]);
		expect(logged.join("\n")).not.toMatch(/secret|ada@example/);
	});
});

describe("allowRequest", () => {
	const handshake = (server: Replica) => request(server.url).get("/socket.io/").query({ EIO: "4", transport: "polling" });

	it("opens an engine connection for a handshake that carries a session cookie", async () => {
		const server = await serve();

		expect((await handshake(server).set("Cookie", COOKIE)).status).toBe(200);
	});

	it("refuses a handshake without a session cookie before an engine connection is opened", async () => {
		const server = await serve();

		// A cookie that is there but not a live session is the middleware's to refuse.
		for (const cookie of [undefined, "other=1", "engageed_session="]) {
			const res = cookie === undefined ? await handshake(server) : await handshake(server).set("Cookie", cookie);
			expect(res.status, String(cookie)).toBe(403);
		}
	});
});
