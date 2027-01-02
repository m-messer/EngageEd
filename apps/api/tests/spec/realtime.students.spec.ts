import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	PARTICIPANT_SOCKET_ERRORS,
	type ParticipantSessionResponse,
	SESSION_SOCKET_ERRORS,
	type SessionState,
	studentWatchAckSchema,
} from "@engageed/shared";
import { DependencyUnavailableError } from "../../src/services/errors";
import { createPostgres, type Postgres } from "../../src/services/postgres";
import type { ParticipantClaims } from "../../src/services/participant-tokens";
import type { ParticipantStore } from "../../src/services/participants";
import { createTestApp, TEST_COOKIE } from "../support/auth";
import { signIn } from "../support/collections";
import {
	client,
	type ConnectOptions,
	connectResult,
	listen,
	loadLiveSessionSeams,
	type LiveSessionSeams,
	quietPeriod,
	type Replica,
	type RealtimeOptions,
	seamProblems,
	type SessionSocket,
	watcher,
	type Watcher,
} from "../support/live-sessions";
import {
	loadParticipantSeams,
	mintToken,
	PARTICIPANT_COOKIE_NAME,
	type ParticipantSeams,
	SECURE_PARTICIPANT_COOKIE_NAME,
	signRawPayload,
	TEST_PARTICIPANT_TOKEN,
} from "../support/participants";
import { closedPort } from "../support/services";

// Acceptance tests for F7 "student join", realtime (rules 10-11), written
// from the acceptance criteria, packages/shared/src/participants.ts and
// ADR-008 before any implementation. One process (the in-memory adapter) and
// no services: instructors sign in on the in-memory stores, and the
// participant store is a stand-in with the store's `current(claims)`, which
// answers for the participants it holds. The behaviour against live Postgres
// and Valkey, two replicas included, is in realtime.live.spec.ts.
//
// The seam (see tests/support/live-sessions.ts): createRealtime also takes
// `participants` (the participant store) and `participantToken`
// ({ secret, ttlSeconds }), and reads the participant cookie named by
// `cookie.secure`. Every refusal is checked next to an accepted connection on
// the same server, so a server that serves no Socket.IO cannot pass them.

const NOT_JOINED = PARTICIPANT_SOCKET_ERRORS.notJoined;
const { notSignedIn: NOT_SIGNED_IN, serviceUnavailable: SERVICE_UNAVAILABLE } = SESSION_SOCKET_ERRORS;
const SECRET = TEST_PARTICIPANT_TOKEN.secret;
const nowSeconds = () => Math.floor(Date.now() / 1000);

let seams: LiveSessionSeams;
let participantSeams: ParticipantSeams;
let unreachable: Postgres;
const servers: Replica[] = [];
const sockets: SessionSocket[] = [];
const watchers: Watcher[] = [];

beforeAll(async () => {
	seams = await loadLiveSessionSeams();
	participantSeams = await loadParticipantSeams();
	unreachable = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
});

afterAll(async () => {
	await unreachable?.close();
});

afterEach(async () => {
	for (const w of watchers.splice(0)) {
		w.close();
	}
	for (const socket of sockets.splice(0)) {
		socket.close();
	}
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A participant of a live session, as the store answers `current` for them. */
function participantOf(sessionId = randomUUID(), name = "Sam"): ParticipantSessionResponse {
	return {
		participant: { id: randomUUID(), displayName: name },
		session: {
			sessionId,
			status: "live",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T20:00:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
			joinCode: "ABC234",
			collectionTitle: "Week 7",
		},
	};
}

/** Exactly the fields of the contract's state, from a participant's session. */
function stateOf({ session }: ParticipantSessionResponse): SessionState {
	return {
		sessionId: session.sessionId,
		status: session.status,
		currentQuestionId: session.currentQuestionId,
		questionPhase: session.questionPhase,
		answerRevealed: session.answerRevealed,
		resultsShown: session.resultsShown,
		updatedAt: session.updatedAt,
		qa: session.qa,
	};
}

/**
 * A participant store holding `known`: `current` answers a participant only
 * for their own session, as the real one does. `down` makes it fail as
 * Postgres being unreachable does.
 */
function memoryParticipants(...known: ParticipantSessionResponse[]) {
	const rows = new Map(known.map((row) => [row.participant.id, row]));
	const control = { down: false, rows };
	const store: ParticipantStore = {
		join: () => Promise.reject(new Error("join is not used by the socket")),
		current: async ({ participantId, sessionId }: ParticipantClaims) => {
			if (control.down) {
				throw new DependencyUnavailableError("postgres");
			}
			const row = rows.get(participantId);
			return row && row.session.sessionId === sessionId ? row : undefined;
		},
	};
	return { store, control };
}

/** The `name=value` participant cookie with a valid token for `row`. */
function cookieFor(row: ParticipantSessionResponse, options: { name?: string; secret?: string; expires?: number } = {}) {
	const token = mintToken(
		{ p: row.participant.id, s: row.session.sessionId, e: options.expires ?? nowSeconds() + 3600 },
		options.secret ?? SECRET,
	);
	return `${options.name ?? PARTICIPANT_COOKIE_NAME}=${token}`;
}

/** Every instructor session answers live, so an instructor may watch any id. */
const anySession = {
	state: async (_ownerId: string, sessionId: string): Promise<SessionState> => ({
		sessionId,
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		updatedAt: "2026-11-19T20:00:00.000Z",
		qa: { open: false, slot: false, perMinute: 5 },
	}),
};

async function serve(options: { participants?: ParticipantStore; cookie?: RealtimeOptions["cookie"] } = {}) {
	const test = createTestApp();
	const cookie = options.cookie ?? TEST_COOKIE;
	const realtime = seams.createRealtime({
		auth: test.auth,
		cookie,
		sessions: anySession,
		participants: options.participants ?? memoryParticipants().store,
		participantToken: TEST_PARTICIPANT_TOKEN,
	});
	const server = await listen(test.app, realtime);
	servers.push(server);
	const ada = await signIn(test.app, test.oidc, "Ada");
	return Object.assign(server, { ada });
}

function attempt(url: string, options: ConnectOptions) {
	const socket = client(url, options);
	sockets.push(socket);
	return connectResult(socket);
}

async function watching(server: Replica, cookie: string, options: Omit<ConnectOptions, "cookie"> = {}) {
	const w = await watcher(server.url, { cookie, ...options });
	watchers.push(w);
	return w;
}

/** A connected socket's student:watch ack, or why it never connected: the two ways a socket can be turned away. */
async function studentWatchOrRefusal(server: Replica, cookie: string): Promise<string> {
	const socket = client(server.url, { cookie });
	sockets.push(socket);
	const result = await connectResult(socket);
	if (!result.connected) {
		return "refused";
	}
	const ack = studentWatchAckSchema.parse(await socket.timeout(3000).emitWithAck("student:watch"));
	return ack.ok ? "watching" : ack.error;
}

describe("F7 realtime seams", () => {
	it("load: createRealtime and the participant store", () => {
		expect(seamProblems()).toEqual([]);
	});
});

describe("rule 10: a socket carrying only a participant cookie", () => {
	it("connects, over long-polling first and over WebSocket alone", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });

		expect(await attempt(server.url, { cookie: server.ada.cookie })).toEqual({ connected: true });
		expect(await attempt(server.url, { cookie: cookieFor(sam) })).toEqual({ connected: true });
		expect(await attempt(server.url, { cookie: cookieFor(sam), transports: ["websocket"] })).toEqual({ connected: true });
	});

	it("is let through to an engine connection by the first long-poll", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });

		const res = await request(server.url).get("/socket.io/").query({ EIO: "4", transport: "polling" }).set("Cookie", cookieFor(sam));
		expect(res.status, res.text).toBe(200);
	});

	it("names the cookie __Host-engageed_participant under COOKIE_SECURE, and no longer accepts the plain name", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store, cookie: { ...TEST_COOKIE, secure: true } });
		// The Origin a browser sends to an https site: the server checks the scheme the Secure cookie implies.
		const origin = server.url.replace("http:", "https:");

		expect(await attempt(server.url, { cookie: cookieFor(sam, { name: SECURE_PARTICIPANT_COOKIE_NAME }), origin })).toEqual({
			connected: true,
		});
		expect((await attempt(server.url, { cookie: cookieFor(sam), origin })).connected).toBe(false);
	});

	it("student:watch acks { ok: true, state } with exactly the session's current state", async () => {
		const sam = participantOf();
		sam.session.currentQuestionId = randomUUID();
		sam.session.questionPhase = "open";
		const server = await serve({ participants: memoryParticipants(sam).store });
		const w = await watching(server, cookieFor(sam));

		const ack = await w.studentWatch();
		expect(studentWatchAckSchema.safeParse(ack).success, JSON.stringify(ack)).toBe(true);
		// toEqual fails on extra keys: no join code, title, participant or instructor.
		expect(ack).toEqual({ ok: true, state: stateOf(sam) });
	});

	it("acks an ended session's state too", async () => {
		const sam = participantOf();
		sam.session.status = "ended";
		const server = await serve({ participants: memoryParticipants(sam).store });
		const w = await watching(server, cookieFor(sam));

		expect(await w.studentWatch()).toEqual({ ok: true, state: stateOf(sam) });
	});

	it("then receives every session:state of its session, ended included, and none of another session's", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });
		const w = await watching(server, cookieFor(sam));
		expect((await w.studentWatch()).ok).toBe(true);
		const sessionId = sam.session.sessionId;
		const questionId = randomUUID();

		server.realtime.sessionChanged({
			sessionId: randomUUID(),
			status: "live",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T20:00:00.500Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		let next = w.nextState();
		server.realtime.sessionChanged({
			sessionId,
			status: "live",
			currentQuestionId: questionId,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T20:00:01.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		expect(await next).toEqual({
			sessionId,
			status: "live",
			currentQuestionId: questionId,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T20:00:01.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});

		next = w.nextState();
		server.realtime.sessionChanged({
			sessionId,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T20:00:02.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		expect(await next).toEqual({
			sessionId,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T20:00:02.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await quietPeriod(200);
		expect(w.states.map((state) => state.sessionId)).toEqual([sessionId, sessionId]);
	});

	it("receives nothing before it sends student:watch", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });
		const idle = await watching(server, cookieFor(sam));
		const active = await watching(server, cookieFor(sam));
		expect((await active.studentWatch()).ok).toBe(true);

		const next = active.nextState();
		server.realtime.sessionChanged({ ...stateOf(sam), updatedAt: "2026-11-19T20:00:01.000Z" });
		await next;
		await quietPeriod(200);
		expect(idle.states).toEqual([]);
	});

	it("survives student:watch without an ack callback or with a payload, and keeps serving", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });
		const w = await watching(server, cookieFor(sam));
		const emit = w.socket.emit.bind(w.socket) as (event: string, ...args: unknown[]) => void;

		emit("student:watch");
		emit("student:watch", { sessionId: randomUUID() });
		emit("student:watch", "x", 42);
		await quietPeriod(200);

		expect(w.socket.connected).toBe(true);
		expect(await w.studentWatch()).toEqual({ ok: true, state: stateOf(sam) });
		const loose = w.socket.timeout(3000) as unknown as { emitWithAck(event: string, ...args: unknown[]): Promise<unknown> };
		const withPayload = await loose.emitWithAck("student:watch", { sessionId: randomUUID() });
		expect(withPayload, "the token names the session, never the payload").toEqual({ ok: true, state: stateOf(sam) });
	});
});

describe("rule 11: what a participant socket may not do", () => {
	it("acks session:watch with NOT_SIGNED_IN, for its own session too, and joins no room by it", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });
		const w = await watching(server, cookieFor(sam));

		for (const sessionId of [sam.session.sessionId, randomUUID()]) {
			expect(await w.watch(sessionId), sessionId).toEqual({ ok: false, error: NOT_SIGNED_IN });
		}
		server.realtime.sessionChanged({ ...stateOf(sam), updatedAt: "2026-11-19T20:00:01.000Z" });
		await quietPeriod(200);
		expect(w.states).toEqual([]);
	});

	it("acks student:watch with notJoined on an instructor's socket that carries no participant cookie", async () => {
		const server = await serve();
		const w = await watching(server, server.ada.cookie);

		expect(await w.studentWatch()).toEqual({ ok: false, error: NOT_JOINED });
		expect((await w.watch(randomUUID())).ok, "the instructor's own watch still works").toBe(true);
	});

	it("refuses a handshake whose only cookie is a participant token that does not verify", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });
		const valid = cookieFor(sam).split("=")[1];
		const [version, body, signature] = valid.split(".");
		const payload = { p: sam.participant.id, s: sam.session.sessionId, e: nowSeconds() + 3600 };

		expect(await attempt(server.url, { cookie: cookieFor(sam) })).toEqual({ connected: true });

		for (const [label, token] of [
			["expired", mintToken({ ...payload, e: nowSeconds() - 1 }, SECRET)],
			["wrongly signed", mintToken(payload, "another-secret-that-is-at-least-32-characters")],
			["tampered payload", `${version}.${mintToken({ ...payload, p: randomUUID() }, SECRET).split(".")[1]}.${signature}`],
			["tampered signature", `${version}.${body}.${signature.slice(0, -2)}${signature.endsWith("AA") ? "BB" : "AA"}`],
			["another version", `v2.${body}.${signature}`],
			["not JSON", signRawPayload("not json", SECRET)],
			["missing claims", mintToken({ p: sam.participant.id }, SECRET)],
			["malformed", "abc"],
			["empty", ""],
		] as const) {
			const cookie = `${PARTICIPANT_COOKIE_NAME}=${token}`;
			expect((await attempt(server.url, { cookie })).connected, label).toBe(false);
			expect((await attempt(server.url, { cookie, transports: ["websocket"] })).connected, `${label} over WebSocket`).toBe(false);
		}
	});

	it("acks student:watch with notJoined when a signed-in instructor's socket carries a participant token that does not verify", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });

		for (const [label, participantCookie] of [
			["expired", cookieFor(sam, { expires: nowSeconds() - 1 })],
			["wrongly signed", cookieFor(sam, { secret: "another-secret-that-is-at-least-32-characters" })],
			["malformed", `${PARTICIPANT_COOKIE_NAME}=abc`],
		] as const) {
			const w = await watching(server, `${server.ada.cookie}; ${participantCookie}`);
			expect(await w.studentWatch(), label).toEqual({ ok: false, error: NOT_JOINED });
		}
	});

	it("turns away a participant who no longer exists: refused at the handshake or acked notJoined", async () => {
		const sam = participantOf();
		const kim = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });

		expect(await studentWatchOrRefusal(server, cookieFor(sam))).toBe("watching");
		expect(["refused", NOT_JOINED]).toContain(await studentWatchOrRefusal(server, cookieFor(kim)));
		// A real participant's id with another session's: the store finds no such participant.
		const crossed = { ...sam, session: { ...sam.session, sessionId: randomUUID() } };
		expect(["refused", NOT_JOINED]).toContain(await studentWatchOrRefusal(server, cookieFor(crossed)));
	});

	it("looks the participant up again on every student:watch: once deleted, a connected socket is acked notJoined", async () => {
		const sam = participantOf();
		const { store, control } = memoryParticipants(sam);
		const server = await serve({ participants: store });
		const w = await watching(server, cookieFor(sam));
		expect((await w.studentWatch()).ok).toBe(true);

		control.rows.delete(sam.participant.id);
		expect(await w.studentWatch()).toEqual({ ok: false, error: NOT_JOINED });
	});

	it("still refuses a handshake with neither cookie", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });
		const handshake = () => request(server.url).get("/socket.io/").query({ EIO: "4", transport: "polling" });

		expect(await attempt(server.url, { cookie: cookieFor(sam) })).toEqual({ connected: true });
		expect((await attempt(server.url, {})).connected).toBe(false);
		expect((await attempt(server.url, { transports: ["websocket"] })).connected).toBe(false);
		expect((await attempt(server.url, { cookie: "other=1" })).connected).toBe(false);
		expect((await handshake()).status).toBe(403);
		expect((await handshake().set("Cookie", `${PARTICIPANT_COOKIE_NAME}=`)).status).toBe(403);
	});

	it("refuses a participant socket whose Origin is not the server's own", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });

		expect(await attempt(server.url, { cookie: cookieFor(sam) })).toEqual({ connected: true });
		for (const origin of ["https://evil.example", "null"]) {
			expect((await attempt(server.url, { cookie: cookieFor(sam), origin })).connected, origin).toBe(false);
		}
	});
});

describe("rule 11: a participant store outage", () => {
	it("acks student:watch with serviceUnavailable when Postgres fails during it", async () => {
		const sam = participantOf();
		const { store, control } = memoryParticipants(sam);
		const server = await serve({ participants: store });
		const w = await watching(server, cookieFor(sam));

		control.down = true;
		expect(await w.studentWatch()).toEqual({ ok: false, error: SERVICE_UNAVAILABLE });
		expect(w.socket.connected).toBe(true);

		control.down = false;
		expect(await w.studentWatch(), "and works again once Postgres is back").toEqual({ ok: true, state: stateOf(sam) });
	});

	it("tells the student the service is unavailable when the real store cannot reach Postgres", async () => {
		const sam = participantOf();
		const server = await serve({ participants: participantSeams.createParticipantStore(unreachable.db) as ParticipantStore });
		const socket = client(server.url, { cookie: cookieFor(sam) });
		sockets.push(socket);

		const result = await connectResult(socket, 8000);
		if (!result.connected) {
			// A server that looks the participant up at the handshake refuses it with the same sentence.
			expect(result.error).toBe(SERVICE_UNAVAILABLE);
			return;
		}
		expect(await socket.timeout(8000).emitWithAck("student:watch")).toEqual({ ok: false, error: SERVICE_UNAVAILABLE });
	}, 20_000);
});

describe("an instructor whose browser also holds a participant cookie", () => {
	it("keeps session:watch, and may student:watch the session the token is for", async () => {
		const sam = participantOf();
		const server = await serve({ participants: memoryParticipants(sam).store });
		const w = await watching(server, `${server.ada.cookie}; ${cookieFor(sam)}`);
		const ownSession = randomUUID();

		expect(await w.watch(ownSession)).toEqual({ ok: true, state: await anySession.state("", ownSession) });
		expect(await w.studentWatch()).toEqual({ ok: true, state: stateOf(sam) });

		const next = w.nextState();
		server.realtime.sessionChanged({
			sessionId: ownSession,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T20:00:03.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		expect((await next).sessionId).toBe(ownSession);
	});
});
