import { afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { createTestApp, TEST_COOKIE } from "../support/auth";
import { signIn } from "../support/collections";
import {
	client,
	connectResult,
	listen,
	loadLiveSessionSeams,
	type LiveSessionSeams,
	type Replica,
	seamProblems,
	type SessionSocket,
} from "../support/live-sessions";

// Acceptance tests for F6 rule 18: who may open a Socket.IO connection. The
// seam is `createRealtime({ auth, cookie, sessions, redisUrl? })` from
// src/realtime.ts, attached to the http server that serves the app (see
// tests/support/live-sessions.ts). These need no services: sign-in runs on
// the in-memory stores, and the handshake never reads a live session, so the
// session store is an empty stand-in. Every refusal is checked next to an
// accepted connection on the same server, so a server that serves no
// Socket.IO at all fails these tests instead of passing them.

let seams: LiveSessionSeams;
const servers: Replica[] = [];
const sockets: SessionSocket[] = [];

beforeAll(async () => {
	seams = await loadLiveSessionSeams();
});

afterEach(async () => {
	for (const socket of sockets.splice(0)) {
		socket.close();
	}
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve() {
	const test = createTestApp();
	const realtime = seams.createRealtime({ auth: test.auth, cookie: TEST_COOKIE, sessions: {} });
	const server = await listen(test.app, realtime);
	servers.push(server);
	const ada = await signIn(test.app, test.oidc, "Ada");
	return { ...test, server, ada };
}

function attempt(url: string, options: Parameters<typeof client>[1]) {
	const socket = client(url, options);
	sockets.push(socket);
	return connectResult(socket);
}

describe("F6 seams", () => {
	it("load: src/realtime.ts exports createRealtime", () => {
		expect(seamProblems()).toEqual([]);
	});
});

describe("rule 18: a connection is accepted only from a signed-in instructor on the same origin", () => {
	it("accepts the session cookie with the server's own Origin, over long-polling first and over WebSocket alone", async () => {
		const { server, ada } = await serve();

		expect(await attempt(server.url, { cookie: ada.cookie })).toEqual({ connected: true });
		expect(await attempt(server.url, { cookie: ada.cookie, transports: ["websocket"] })).toEqual({ connected: true });
	});

	it("refuses a connection without a session cookie, with a forged one, or after signing out", async () => {
		const { app, server, ada } = await serve();

		expect(await attempt(server.url, { cookie: ada.cookie })).toEqual({ connected: true });

		for (const [label, cookie] of [
			["no cookie", undefined],
			["a forged session id", `engageed_session=${"A".repeat(43)}`],
			["a malformed value", "engageed_session=abc"],
		] as const) {
			const result = await attempt(server.url, { cookie });
			expect(result.connected, label).toBe(false);
			const viaWebSocket = await attempt(server.url, { cookie, transports: ["websocket"] });
			expect(viaWebSocket.connected, `${label} over WebSocket`).toBe(false);
		}

		await request(app).post("/api/auth/logout").set("Cookie", ada.cookie).send({});
		expect((await attempt(server.url, { cookie: ada.cookie })).connected, "after signing out").toBe(false);
	});

	it("refuses a signed-in instructor whose Origin is not the server's own", async () => {
		const { server, ada } = await serve();
		const port = new URL(server.url).port;

		expect(await attempt(server.url, { cookie: ada.cookie, origin: `http://127.0.0.1:${port}` })).toEqual({ connected: true });

		for (const origin of ["https://evil.example", `http://127.0.0.1:${Number(port) + 1}`, `https://127.0.0.1:${port}`, "null"]) {
			expect((await attempt(server.url, { cookie: ada.cookie, origin })).connected, origin).toBe(false);
			expect(
				(await attempt(server.url, { cookie: ada.cookie, origin, transports: ["websocket"] })).connected,
				`${origin} over WebSocket`,
			).toBe(false);
		}
	});
});
