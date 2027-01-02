import { randomUUID } from "node:crypto";
import express, { type Express } from "express";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import type { ParticipantSessionResponse, SessionState } from "@engageed/shared";
import {
	createRealtime,
	STUDENT_WATCH_BURST,
	STUDENT_WATCH_INTERVAL_MS,
	type Realtime,
	type RealtimeOptions,
} from "../../src/realtime";
import { NOT_SIGNED_IN } from "../../src/middleware/auth";
import { createAuthService, type AuthService } from "../../src/services/auth";
import { describeErrorForLog } from "../../src/middleware/errors";
import { DependencyUnavailableError } from "../../src/services/errors";
import type { LiveSessionStore } from "../../src/services/live-sessions";
import { signParticipantToken, type ParticipantClaims } from "../../src/services/participant-tokens";
import type { ParticipantStore } from "../../src/services/participants";
import {
	createFakeOidc,
	createMemoryRateLimiter,
	createMemorySessionStore,
	createMemorySignInFlowStore,
	createMemoryUserStore,
	createTestApp,
	DEFAULT_LIMITS,
	TEST_COOKIE,
	unusedAuth,
} from "../support/auth";
import { signIn } from "../support/collections";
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
	return {
		sessionId,
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		updatedAt,
		qa: { open: false, slot: false, perMinute: 5 },
	};
}

/** A store whose `state` answers the given state for every session. */
function storeAnswering(state: (sessionId: string) => Promise<SessionState | undefined>): LiveSessionStore {
	return { state: (_ownerId: string, sessionId: string) => state(sessionId) } as unknown as LiveSessionStore;
}

async function serve(options: Partial<RealtimeOptions> = {}, app: Express = express()) {
	const realtime = createRealtime({
		auth: signedIn,
		cookie: TEST_COOKIE,
		sessions: storeAnswering(async (sessionId) => liveState(sessionId)),
		log: () => undefined,
		...options,
	});
	const server = await listen(app, realtime);
	servers.push(server);
	return Object.assign(server, { realtime });
}

/** Resolves with the reason the client was disconnected, or "still connected" after `ms`. */
function disconnection(w: Watcher, ms = 2000): Promise<string> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve("still connected"), ms);
		w.socket.once("disconnect", (reason) => {
			clearTimeout(timer);
			resolve(reason);
		});
	});
}

async function watching(server: Replica, cookie = COOKIE) {
	const w = await watcher(server.url, { cookie });
	watchers.push(w);
	return w;
}

describe("sessionChanged", () => {
	it("sends watchers the state's contract fields, updatedAt and qa included, and nothing else", async () => {
		const server = await serve();
		const sessionId = randomUUID();
		const w = await watching(server);
		expect((await w.watch(sessionId)).ok).toBe(true);

		const next = w.nextState();
		server.realtime.sessionChanged({
			...liveState(sessionId, "2026-11-17T20:00:01.234Z"),
			currentQuestionId: sessionId,
			questionPhase: "open",
			instructorId: INSTRUCTOR.id,
		} as SessionState);

		expect(await next).toEqual({
			sessionId,
			status: "live",
			currentQuestionId: sessionId,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T20:00:01.234Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
	});

	it("sends only the contract's Q&A state, never anything else the caller's qa carries", async () => {
		const server = await serve();
		const sessionId = randomUUID();
		const w = await watching(server);
		expect((await w.watch(sessionId)).ok).toBe(true);

		const next = w.nextState();
		server.realtime.sessionChanged({
			...liveState(sessionId),
			qa: { open: true, slot: false, perMinute: 9, enabled: true },
		} as SessionState);

		expect((await next).qa).toEqual({ open: true, slot: false, perMinute: 9 });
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

	describe("signing in fails that way on a socket that also holds a participant token", () => {
		const PARTICIPANT_TOKEN = { secret: "handlers-outage-participant-token-secret-0123", ttlSeconds: 3600 };
		const claims = { participantId: randomUUID(), sessionId: randomUUID() };
		const participants: ParticipantStore = {
			join: () => Promise.reject(new Error("not used")),
			current: async () => ({
				participant: { id: claims.participantId, displayName: "Sam" },
				session: { ...liveState(claims.sessionId), joinCode: "ABC234", collectionTitle: "Week 7" },
			}),
		};
		const outage = new DependencyUnavailableError("redis");

		it("admits it as a participant only, logs the failure scrubbed, and keeps student updates", async () => {
			const logged: string[] = [];
			const server = await serve({
				auth: { ...unusedAuth, authenticate: () => Promise.reject(outage) },
				participants,
				participantToken: PARTICIPANT_TOKEN,
				log: (message) => logged.push(message),
			});
			const token = signParticipantToken(claims, PARTICIPANT_TOKEN);
			const w = await watching(server, `${COOKIE}; engageed_participant=${token}`);

			expect(await w.studentWatch()).toEqual({ ok: true, state: liveState(claims.sessionId) });
			expect(await w.watch(randomUUID()), "not signed in as the instructor").toEqual({ ok: false, error: NOT_SIGNED_IN });
			const next = w.nextState();
			server.realtime.sessionChanged(liveState(claims.sessionId, "2026-11-17T20:00:09.000Z"));
			expect((await next).updatedAt).toBe("2026-11-17T20:00:09.000Z");
			expect(logged).toEqual([`socket.io handshake: ${describeErrorForLog(outage)}`]);
			expect(logged.join("\n")).not.toContain(token);
		});

		it("still refuses it when the participant token does not verify", async () => {
			const server = await serve({
				auth: { ...unusedAuth, authenticate: () => Promise.reject(outage) },
				participants,
				participantToken: PARTICIPANT_TOKEN,
			});
			const socket = client(server.url, { cookie: `${COOKIE}; engageed_participant=abc` });
			try {
				expect(await connectResult(socket)).toEqual({ connected: false, error: SERVICE_UNAVAILABLE });
			} finally {
				socket.close();
			}
		});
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

describe("when a sign-in session ends", () => {
	const OTHER_COOKIE = `engageed_session=${"B".repeat(43)}`;

	it("sessionEnded disconnects that session's sockets and no one else's", async () => {
		const server = await serve();
		const [mine, alsoMine, theirs] = [await watching(server), await watching(server), await watching(server, OTHER_COOKIE)];
		const reasons = Promise.all([disconnection(mine), disconnection(alsoMine), disconnection(theirs, 500)]);

		server.realtime.sessionEnded("A".repeat(43));

		expect(await reasons).toEqual(["io server disconnect", "io server disconnect", "still connected"]);
	});

	it("disconnects the socket when its instructor signs out through the API", async () => {
		const oidc = createFakeOidc();
		let realtime: Realtime | undefined;
		const auth = createAuthService({
			users: createMemoryUserStore(),
			sessions: createMemorySessionStore(),
			flows: createMemorySignInFlowStore(),
			oidc,
			limiter: createMemoryRateLimiter(),
			limits: DEFAULT_LIMITS,
			onSessionEnded: (sessionId) => realtime?.sessionEnded(sessionId),
		});
		const { app } = createTestApp({ auth });
		const server = await serve({ auth }, app);
		realtime = server.realtime;
		const ada = await signIn(app, oidc, "Ada");
		const w = await watching(server, ada.cookie);
		const reason = disconnection(w);

		await request(app).post("/api/auth/logout").set("Cookie", ada.cookie).send({}).expect(204);

		expect(await reason).toBe("io server disconnect");
	});

	it("re-checks the sign-in on every session:watch, and disconnects once it has ended", async () => {
		let signedInNow = true;
		const server = await serve({
			auth: {
				...unusedAuth,
				authenticate: async () => (signedInNow ? { user: INSTRUCTOR, expiresInSeconds: 600 } : undefined),
			},
		});
		const w = await watching(server);
		expect((await w.watch(randomUUID())).ok).toBe(true);

		signedInNow = false;
		const reason = disconnection(w);
		expect(await w.watch(randomUUID())).toEqual({ ok: false, error: NOT_SIGNED_IN });
		expect(await reason).toBe("io server disconnect");
	});
});

describe("session:watch reads the state again after joining", () => {
	it("acks the state read after joining, so a change between the first read and the join is not missed", async () => {
		const sessionId = randomUUID();
		const reads = [
			liveState(sessionId, "2026-11-17T20:00:00.000Z"),
			{ ...liveState(sessionId, "2026-11-17T20:00:00.001Z"), currentQuestionId: sessionId, questionPhase: "open" as const },
		];
		const server = await serve({ sessions: storeAnswering(async () => reads.shift()) });
		const w = await watching(server);

		expect(await w.watch(sessionId)).toEqual({
			ok: true,
			state: {
				sessionId,
				status: "live",
				currentQuestionId: sessionId,
				questionPhase: "open",
				answerRevealed: false,
				resultsShown: false,
				updatedAt: "2026-11-17T20:00:00.001Z",
				qa: { open: false, slot: false, perMinute: 5 },
			},
		});
	});

	it("answers not found, and is told nothing more, when the session is gone by the second read", async () => {
		const sessionId = randomUUID();
		const reads: (SessionState | undefined)[] = [liveState(sessionId), undefined];
		const server = await serve({ sessions: storeAnswering(async () => reads.shift()) });
		const w = await watching(server);

		expect(await w.watch(sessionId)).toEqual({ ok: false, error: "Session not found." });
		server.realtime.sessionChanged(liveState(sessionId, "2026-11-17T20:00:05.000Z"));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(w.states).toEqual([]);
	});
});

describe("student:watch", () => {
	const PARTICIPANT_TOKEN = { secret: "handlers-participant-token-secret-0123456789", ttlSeconds: 3600 };
	const NOT_JOINED = "You have not joined this session.";

	function joined(sessionId: string, participantId = randomUUID()): ParticipantSessionResponse {
		return {
			participant: { id: participantId, displayName: "Sam" },
			session: { ...liveState(sessionId), joinCode: "ABC234", collectionTitle: "Week 7" },
		};
	}

	/** A participant store whose `current` is `current`. */
	function participantsAnswering(current: ParticipantStore["current"]): ParticipantStore {
		return { join: () => Promise.reject(new Error("not used")), current };
	}

	function participantCookie(claims: ParticipantClaims, now?: number) {
		return `engageed_participant=${signParticipantToken(claims, PARTICIPANT_TOKEN, now)}`;
	}

	it("reads the participant again after joining, and is told nothing when they are gone by then", async () => {
		const claims = { participantId: randomUUID(), sessionId: randomUUID() };
		const reads = [joined(claims.sessionId, claims.participantId), undefined];
		const server = await serve({
			participants: participantsAnswering(async () => reads.shift()),
			participantToken: PARTICIPANT_TOKEN,
		});
		const w = await watching(server, participantCookie(claims));

		expect(await w.studentWatch()).toEqual({ ok: false, error: NOT_JOINED });
		expect(reads).toEqual([]);
		server.realtime.sessionChanged(liveState(claims.sessionId, "2026-11-17T20:00:05.000Z"));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(w.states).toEqual([]);
	});

	it("checks the token's expiry again, so a socket that outlives its token cannot watch", async () => {
		const claims = { participantId: randomUUID(), sessionId: randomUUID() };
		// Valid for at least one more second, and expired within about two.
		const issued = Math.floor(Date.now() / 1000) - PARTICIPANT_TOKEN.ttlSeconds + 2;
		const server = await serve({
			participants: participantsAnswering(async () => joined(claims.sessionId, claims.participantId)),
			participantToken: PARTICIPANT_TOKEN,
		});
		const w = await watching(server, participantCookie(claims, issued));

		await new Promise((resolve) => setTimeout(resolve, 2100));
		expect(await w.studentWatch()).toEqual({ ok: false, error: NOT_JOINED });
	});

	describe("is limited per socket, so a flood cannot hammer Postgres", () => {
		/** A store that counts `current` calls and holds each until `release`. */
		function countingParticipants(claims: ParticipantClaims & { participantId: ReturnType<typeof randomUUID> }, hold = false) {
			const calls = { count: 0 };
			let release: () => void = () => undefined;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const store = participantsAnswering(async () => {
				calls.count += 1;
				if (hold) {
					await held;
				}
				return joined(claims.sessionId, claims.participantId);
			});
			return { store, calls, release };
		}

		it("answers serviceUnavailable to a watch sent while another is in flight, without reading", async () => {
			const claims = { participantId: randomUUID(), sessionId: randomUUID() };
			const { store, calls, release } = countingParticipants(claims, true);
			const server = await serve({ participants: store, participantToken: PARTICIPANT_TOKEN });
			const w = await watching(server, participantCookie(claims));

			const first = w.studentWatch();
			const flood = await Promise.all(Array.from({ length: 20 }, () => w.studentWatch()));
			expect(flood).toEqual(Array.from({ length: 20 }, () => ({ ok: false, error: SERVICE_UNAVAILABLE })));
			expect(calls.count).toBe(1);

			release();
			expect((await first).ok).toBe(true);
			expect(calls.count).toBe(2);
		});

		it("answers serviceUnavailable to sequential watches beyond the burst, then allows one per interval", async () => {
			const claims = { participantId: randomUUID(), sessionId: randomUUID() };
			const { store, calls } = countingParticipants(claims);
			const server = await serve({ participants: store, participantToken: PARTICIPANT_TOKEN });
			const w = await watching(server, participantCookie(claims));

			const acks = [];
			for (let i = 0; i < 30; i++) {
				acks.push(await w.studentWatch());
			}
			const allowed = acks.filter((ack) => ack.ok).length;
			expect(allowed).toBeGreaterThanOrEqual(1);
			expect(allowed).toBeLessThanOrEqual(STUDENT_WATCH_BURST + 1);
			expect(acks.slice(STUDENT_WATCH_BURST + 1)).toContainEqual({ ok: false, error: SERVICE_UNAVAILABLE });
			expect(calls.count).toBe(2 * allowed);

			await new Promise((resolve) => setTimeout(resolve, STUDENT_WATCH_INTERVAL_MS + 100));
			expect((await w.studentWatch()).ok, "allowed again after the interval").toBe(true);
		});

		it("gives a new socket, as on reconnect, fresh limits", async () => {
			const claims = { participantId: randomUUID(), sessionId: randomUUID() };
			const { store } = countingParticipants(claims);
			const server = await serve({ participants: store, participantToken: PARTICIPANT_TOKEN });
			const first = await watching(server, participantCookie(claims));
			for (let i = 0; i < STUDENT_WATCH_BURST + 2; i++) {
				await first.studentWatch();
			}
			expect(await first.studentWatch()).toEqual({ ok: false, error: SERVICE_UNAVAILABLE });
			first.close();

			const again = await watching(server, participantCookie(claims));
			expect((await again.studentWatch()).ok).toBe(true);
		});

		it("leaves session:watch unlimited on a socket that also holds a participant token", async () => {
			const claims = { participantId: randomUUID(), sessionId: randomUUID() };
			const { store } = countingParticipants(claims);
			const server = await serve({ participants: store, participantToken: PARTICIPANT_TOKEN });
			const w = await watching(server, `${COOKIE}; ${participantCookie(claims)}`);
			for (let i = 0; i < STUDENT_WATCH_BURST + 2; i++) {
				await w.studentWatch();
			}
			expect(await w.studentWatch()).toEqual({ ok: false, error: SERVICE_UNAVAILABLE });

			const acks = await Promise.all(Array.from({ length: 10 }, () => w.watch(randomUUID())));
			expect(acks.every((ack) => ack.ok)).toBe(true);
		});
	});

	it("acks a generic sentence and logs the error scrubbed, never the token", async () => {
		const error = Object.assign(new Error("Failed query: select secret"), { params: ["sam"] });
		const logged: string[] = [];
		const claims = { participantId: randomUUID(), sessionId: randomUUID() };
		const cookie = participantCookie(claims);
		const server = await serve({
			participants: participantsAnswering(() => Promise.reject(error)),
			participantToken: PARTICIPANT_TOKEN,
			log: (message) => logged.push(message),
		});
		const w = await watching(server, cookie);

		expect(await w.studentWatch()).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
		expect(logged).toEqual([`socket.io student:watch: ${describeErrorForLog(error)}`]);
		expect(logged.join("\n")).not.toContain(cookie.split("=")[1]);
	});
});

describe("the instructor room", () => {
	const PARTICIPANT_TOKEN = { secret: "handlers-instructor-room-token-secret-01234", ttlSeconds: 3600 };
	const sessionId = randomUUID();
	const claims = { participantId: randomUUID(), sessionId };
	const participants: ParticipantStore = {
		join: () => Promise.reject(new Error("not used")),
		current: async () => ({
			participant: { id: claims.participantId, displayName: "Sam" },
			session: { ...liveState(sessionId), joinCode: "ABC234", collectionTitle: "Week 7" },
		}),
	};
	const PARTICIPANT_COOKIE = `engageed_participant=${signParticipantToken(claims, PARTICIPANT_TOKEN)}`;
	/** What a test sends to the instructor room: told apart from session:state pushes by its updatedAt. */
	const FOR_INSTRUCTORS = liveState(sessionId, "2026-11-17T21:00:00.000Z");

	const serveWithStudents = (options: Partial<RealtimeOptions> = {}) =>
		serve({ participants, participantToken: PARTICIPANT_TOKEN, ...options });

	/** Sends FOR_INSTRUCTORS, then a shared session:state, and resolves once the latter arrives at `w`. */
	async function sendBoth(server: Awaited<ReturnType<typeof serve>>, w: Watcher) {
		const next = w.nextState();
		server.realtime.toInstructors(sessionId.toUpperCase(), "session:state", FOR_INSTRUCTORS);
		server.realtime.sessionChanged(liveState(sessionId, "2026-11-17T21:00:01.000Z"));
		await next;
		await new Promise((resolve) => setTimeout(resolve, 100));
		return w.states.map((state) => state.updatedAt);
	}

	it("is joined by an instructor's session:watch, which hears toInstructors", async () => {
		const server = await serveWithStudents();
		const w = await watching(server);
		expect((await w.watch(sessionId)).ok).toBe(true);

		expect(await sendBoth(server, w)).toEqual(["2026-11-17T21:00:00.000Z", "2026-11-17T21:00:01.000Z"]);
	});

	it("is never joined by student:watch, even on a socket that also holds the instructor's cookie", async () => {
		const server = await serveWithStudents();
		for (const cookie of [PARTICIPANT_COOKIE, `${COOKIE}; ${PARTICIPANT_COOKIE}`]) {
			const w = await watching(server, cookie);
			expect((await w.studentWatch()).ok, cookie).toBe(true);
			w.states.splice(0);

			expect(await sendBoth(server, w), cookie).toEqual(["2026-11-17T21:00:01.000Z"]);
		}
	});

	it("is joined by session:watch on a socket that also holds a participant cookie", async () => {
		const server = await serveWithStudents();
		const w = await watching(server, `${COOKIE}; ${PARTICIPANT_COOKIE}`);
		expect((await w.studentWatch()).ok).toBe(true);
		expect((await w.watch(sessionId)).ok).toBe(true);

		expect(await sendBoth(server, w)).toEqual(["2026-11-17T21:00:00.000Z", "2026-11-17T21:00:01.000Z"]);
	});

	it("is left again, with the shared room, when the session is gone by the second read", async () => {
		const reads: (SessionState | undefined)[] = [liveState(sessionId), undefined];
		const server = await serveWithStudents({ sessions: storeAnswering(async () => reads.shift()) });
		const w = await watching(server);
		expect((await w.watch(sessionId)).ok).toBe(false);

		server.realtime.toInstructors(sessionId, "session:state", FOR_INSTRUCTORS);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(w.states).toEqual([]);
	});
});
