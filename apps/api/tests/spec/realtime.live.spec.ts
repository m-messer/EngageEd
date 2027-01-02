import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Redis } from "ioredis";
import { eq } from "drizzle-orm";
import { participants } from "@engageed/db";
import { collectionResponseSchema, PARTICIPANT_SOCKET_ERRORS, participantSessionResponseSchema, SESSION_SOCKET_ERRORS, sessionResponseSchema, sessionStateSchema, type SessionState, watchSessionAckSchema } from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import type { Realtime as SourceRealtime } from "../../src/realtime";
import { createPostgres, type Postgres } from "../../src/services/postgres";
import { createFakeOidc } from "../support/auth";
import { signIn, type SignedInInstructor } from "../support/collections";
import {
	client,
	connectResult,
	http,
	loadLiveSessionSeams,
	quietPeriod,
	type LiveSessionSeams,
	type Replica,
	seamProblems,
	startReplica,
	watcher,
	type Watcher,
} from "../support/live-sessions";
import {
	loadParticipantSeams,
	mintToken,
	PARTICIPANT_COOKIE_NAME,
	participantSeamProblems,
	participantToken,
	type ParticipantSeams,
	TEST_PARTICIPANT_TOKEN,
} from "../support/participants";
import { createQuestion, mcqInput } from "../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../support/services";

// Acceptance tests for F6 rules 19-22: watching a session over Socket.IO.
//
// The seam (see tests/support/live-sessions.ts) is
//   createRealtime({ auth, cookie, sessions, redisUrl? }): Realtime
// from src/realtime.ts, where Realtime is { attach(server), sessionChanged(state), close() }
// and the session routes are given it as `events`. Each replica here is a
// real http server serving the app with Socket.IO attached, and clients are
// socket.io-client over long-polling then WebSocket, as browsers connect.
// Rule 20's two-replica proof gives both replicas the Redis adapter on live
// Valkey.
//
// F7 rules 10-11 (students watching a session) use the same replicas, which
// also mount the participants router and give createRealtime the participant
// store and TEST_PARTICIPANT_TOKEN (`participants`, `participantToken`; see
// tests/support/live-sessions.ts). Students join through POST
// /api/participants and connect with only the cookie it sets. Skipped when Postgres or Valkey does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("realtime (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const SESSION_NOT_FOUND = "Session not found.";
/** The Q&A state of a session whose Q&A was never switched on (F18). */
const QA_CLOSED_DEFAULT = { open: false, slot: false, perMinute: 5 };

describe.skipIf(!reachable)("realtime against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:realtime:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let seams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	/** In-memory adapter: one process. */
	let single: Replica;
	/** Two replicas sharing Valkey through the Redis adapter. */
	let left: Replica;
	let right: Replica;

	const replica = async (realtimeRedis: boolean, track = true) => {
		const started = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams,
			connections,
			realtimeRedis,
			participants: participantSeams,
		});
		if (track) {
			replicas.push(started);
		}
		return started;
	};

	beforeAll(async () => {
		seams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		single = await replica(false);
		left = await replica(true);
		right = await replica(true);
	});

	afterEach(() => {
		for (const w of watchers.splice(0)) {
			w.close();
		}
	});

	afterAll(async () => {
		await Promise.all(replicas.map((r) => r.close()));
		const keys = connections[0] ? await connections[0].keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await connections[0].del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit()));
		await postgres?.close();
		await database?.drop();
	});

	async function watching(r: Replica, who: SignedInInstructor) {
		const w = await watcher(r.url, { cookie: who.cookie });
		watchers.push(w);
		return w;
	}

	/** A live session of `who`'s with two questions, started through `r`. */
	async function liveSession(r: Replica, who: SignedInInstructor) {
		const res = await http(r).post("/api/collections").set("Cookie", who.cookie).send({ title: "Realtime" }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: McqQuestion[] = [];
		for (const prompt of ["First?", "Second?"]) {
			questions.push((await createQuestion(r.app, who, collection.id, mcqInput(prompt))) as McqQuestion);
		}
		const startRes = await http(r).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		expect(startRes.status, startRes.text).toBe(201);
		return { collection, questions, session: sessionResponseSchema.parse(startRes.body).session };
	}

	const setCurrent = (r: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(r).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const end = (r: Replica, sessionId: string, who: SignedInInstructor) =>
		http(r).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});

	/** The payload is exactly the contract's state: these seven keys and nothing else. */
	function expectExactState(received: unknown, expected: SessionState) {
		expect(sessionStateSchema.strict().parse(received)).toEqual(expected);
		expect(Object.keys(received as object).sort()).toEqual([
			"answerRevealed",
			"currentQuestionId",
			"qa",
			"questionPhase",
			"resultsShown",
			"sessionId",
			"status",
			"updatedAt",
		]);
	}

	/** The session a successful change answered with: its updatedAt is the one the matching state must carry. */
	function changed(res: { status: number; text: string; body: unknown }) {
		expect(res.status, res.text).toBe(200);
		return sessionResponseSchema.parse(res.body).session;
	}

	it("loads the F6 seams", () => {
		expect(seamProblems()).toEqual([]);
	});

	describe("rule 19: session:watch", () => {
		it("acks { ok: true, state } for the instructor's own session", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { questions: [q1], session } = await liveSession(single, ada);
			const w = await watching(single, ada);

			const ack = watchSessionAckSchema.parse(await w.watch(session.id));
			expect(ack.ok).toBe(true);
			expectExactState((ack as { state: unknown }).state, {
				sessionId: session.id,
				status: "live",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				resultsShown: false,
				updatedAt: session.updatedAt,
				qa: QA_CLOSED_DEFAULT,
			});

			const opened = changed(await setCurrent(single, session.id, ada, q1.id));
			expect(Date.parse(opened.updatedAt)).toBeGreaterThan(Date.parse(session.updatedAt));
			const later = await watching(single, ada);
			expect(await later.watch(session.id)).toEqual({
				ok: true,
				state: {
					sessionId: session.id,
					status: "live",
					currentQuestionId: q1.id,
					questionPhase: "open",
					answerRevealed: false,
					resultsShown: false,
					updatedAt: opened.updatedAt,
					qa: QA_CLOSED_DEFAULT,
				},
			});
		});

		it("acks an ended session's state too", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { session } = await liveSession(single, ada);
			const ended = changed(await end(single, session.id, ada));

			const w = await watching(single, ada);
			expect(await w.watch(session.id)).toEqual({
				ok: true,
				state: {
					sessionId: session.id,
					status: "ended",
					currentQuestionId: null,
					questionPhase: null,
					answerRevealed: false,
					resultsShown: false,
					updatedAt: ended.updatedAt,
					qa: QA_CLOSED_DEFAULT,
				},
			});
		});

		it("acks { ok: false, error: 'Session not found.' } for another instructor's, a missing and a malformed id, and joins nothing", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const bob = await signIn(single.app, oidc, "Bob");
			const { questions: [q1], session } = await liveSession(single, ada);
			const bobs = await watching(single, bob);

			for (const sessionId of [session.id, randomUUID(), "abc", session.id.slice(0, 35)]) {
				expect(await bobs.watch(sessionId), String(sessionId)).toEqual({ ok: false, error: SESSION_NOT_FOUND });
			}

			const adas = await watching(single, ada);
			expect((await adas.watch(session.id)).ok).toBe(true);
			expect((await setCurrent(single, session.id, ada, q1.id)).status).toBe(200);
			await adas.nextState();
			await quietPeriod();
			expect(bobs.states).toEqual([]);
		});

		it("answers a malformed payload with { ok: false } and keeps serving", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { session } = await liveSession(single, ada);
			const w = await watching(single, ada);

			for (const payload of [null, "x", 42, [], {}, { sessionId: 5 }, { sessionId: null }]) {
				const ack = await w.socket.timeout(3000).emitWithAck("session:watch", payload as never);
				expect(watchSessionAckSchema.parse(ack).ok, JSON.stringify(payload)).toBe(false);
			}
			expect((await w.watch(session.id)).ok).toBe(true);
			expect(w.socket.connected).toBe(true);
		});

		it("survives a watch without an ack callback, or with no arguments at all", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { session } = await liveSession(single, ada);
			const w = await watching(single, ada);

			(w.socket.emit as (event: string, ...args: unknown[]) => void)("session:watch", { sessionId: session.id });
			(w.socket.emit as (event: string, ...args: unknown[]) => void)("session:watch");
			(w.socket.emit as (event: string, ...args: unknown[]) => void)("session:watch", { sessionId: "abc" });
			await quietPeriod(200);

			expect(await w.watch(session.id)).toEqual({
				ok: true,
				state: {
					sessionId: session.id,
					status: "live",
					currentQuestionId: null,
					questionPhase: null,
					answerRevealed: false,
					resultsShown: false,
					updatedAt: session.updatedAt,
					qa: QA_CLOSED_DEFAULT,
				},
			});
			const another = await watching(single, ada);
			expect((await another.watch(session.id)).ok).toBe(true);
		});
	});

	describe("rule 20: everyone watching hears every change made through the REST routes", () => {
		it("sends session:state on open, replace, close and end", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { questions: [q1, q2], session } = await liveSession(single, ada);
			const first = await watching(single, ada);
			const second = await watching(single, ada);
			expect((await first.watch(session.id)).ok).toBe(true);
			expect((await second.watch(session.id)).ok).toBe(true);

			const steps: [() => ReturnType<typeof end>, Omit<SessionState, "updatedAt">][] = [
				[
					() => setCurrent(single, session.id, ada, q1.id),
					{ sessionId: session.id, status: "live", currentQuestionId: q1.id, questionPhase: "open", answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
				[
					() => setCurrent(single, session.id, ada, q2.id),
					{ sessionId: session.id, status: "live", currentQuestionId: q2.id, questionPhase: "open", answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
				[
					() => setCurrent(single, session.id, ada, null),
					{ sessionId: session.id, status: "live", currentQuestionId: null, questionPhase: null, answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
				[
					() => setCurrent(single, session.id, ada, q1.id),
					{ sessionId: session.id, status: "live", currentQuestionId: q1.id, questionPhase: "open", answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
				[
					() => end(single, session.id, ada),
					{ sessionId: session.id, status: "ended", currentQuestionId: null, questionPhase: null, answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
			];
			let previous = session.updatedAt;
			for (const [change, expected] of steps) {
				const [a, b] = [first.nextState(), second.nextState()];
				const after = changed(await change());
				expect(Date.parse(after.updatedAt), JSON.stringify(expected)).toBeGreaterThan(Date.parse(previous));
				previous = after.updatedAt;
				expectExactState(await a, { ...expected, updatedAt: after.updatedAt });
				expectExactState(await b, { ...expected, updatedAt: after.updatedAt });
			}
		});

		it("sends nothing for a refused change", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const bob = await signIn(single.app, oidc, "Bob");
			const { session } = await liveSession(single, ada);
			const w = await watching(single, ada);
			expect((await w.watch(session.id)).ok).toBe(true);

			expect((await setCurrent(single, session.id, ada, randomUUID())).status).toBe(404);
			expect((await setCurrent(single, session.id, bob, null)).status).toBe(404);
			expect((await end(single, session.id, bob)).status).toBe(404);
			await quietPeriod();
			expect(w.states).toEqual([]);
		});

		it("reaches a watcher on one replica when the change is made through another, through Valkey", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const { questions: [q1], session } = await liveSession(left, ada);
			const onLeft = await watching(left, ada);
			const onRight = await watching(right, ada);
			expect((await onLeft.watch(session.id)).ok).toBe(true);
			expect((await onRight.watch(session.id)).ok).toBe(true);

			let [l, r] = [onLeft.nextState(), onRight.nextState()];
			const opened = changed(await setCurrent(right, session.id, ada, q1.id));
			expectExactState(await l, {
				sessionId: session.id,
				status: "live",
				currentQuestionId: q1.id,
				questionPhase: "open",
				answerRevealed: false,
				resultsShown: false,
				updatedAt: opened.updatedAt,
				qa: QA_CLOSED_DEFAULT,
			});
			expectExactState(await r, {
				sessionId: session.id,
				status: "live",
				currentQuestionId: q1.id,
				questionPhase: "open",
				answerRevealed: false,
				resultsShown: false,
				updatedAt: opened.updatedAt,
				qa: QA_CLOSED_DEFAULT,
			});

			[l, r] = [onLeft.nextState(), onRight.nextState()];
			const ended = changed(await end(left, session.id, ada));
			expect(Date.parse(ended.updatedAt)).toBeGreaterThan(Date.parse(opened.updatedAt));
			expectExactState(await l, {
				sessionId: session.id,
				status: "ended",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				resultsShown: false,
				updatedAt: ended.updatedAt,
				qa: QA_CLOSED_DEFAULT,
			});
			expectExactState(await r, {
				sessionId: session.id,
				status: "ended",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				resultsShown: false,
				updatedAt: ended.updatedAt,
				qa: QA_CLOSED_DEFAULT,
			});
		});
	});

	describe("rule 21: only that session's watchers, and only the state", () => {
		it("sends watchers of another session nothing", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const mine = await liveSession(left, ada);
			const other = await liveSession(left, ada);
			const watchingMine = await watching(right, ada);
			const watchingOther = await watching(right, ada);
			const watchingNothing = await watching(left, ada);
			expect((await watchingMine.watch(mine.session.id)).ok).toBe(true);
			expect((await watchingOther.watch(other.session.id)).ok).toBe(true);

			const next = watchingMine.nextState();
			expect((await setCurrent(left, mine.session.id, ada, mine.questions[0].id)).status).toBe(200);
			await next;
			await quietPeriod();

			expect(watchingOther.states).toEqual([]);
			expect(watchingNothing.states).toEqual([]);
		});

		it("never carries the instructor, the question's content or its correct answers", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { questions: [q1], session } = await liveSession(single, ada);
			const w = await watching(single, ada);
			const ack = await w.watch(session.id);
			const next = w.nextState();
			expect((await setCurrent(single, session.id, ada, q1.id)).status).toBe(200);
			const state = await next;

			for (const payload of [JSON.stringify(ack), JSON.stringify(state)]) {
				expect(payload).not.toContain(ada.id);
				expect(payload).not.toContain(q1.prompt);
				expect(payload).not.toContain(q1.content.options[0].text);
				expect(payload).not.toMatch(/correct|owner|joinCode/i);
			}
		});
	});

	describe("rule 22: shutdown", () => {
		it("close() disconnects every client and frees the http server, with the Redis adapter in use", async () => {
			const own = await replica(true, false);
			try {
				await closesCleanly(own);
			} finally {
				own.server.closeAllConnections();
				own.server.close();
			}
		});

		async function closesCleanly(own: Replica) {
			const ada = await signIn(own.app, oidc, "Ada");
			const { session } = await liveSession(own, ada);
			const w = await watcher(own.url, { cookie: ada.cookie });
			watchers.push(w);
			expect((await w.watch(session.id)).ok).toBe(true);
			const disconnected = new Promise<void>((resolve) => w.socket.once("disconnect", () => resolve()));

			await own.realtime.close();
			await expect(Promise.race([disconnected.then(() => "disconnected"), quietPeriod(3000).then(() => "still connected")])).resolves.toBe(
				"disconnected",
			);

			// As src/shutdown.ts does: no new connections, idle ones closed; nothing of Socket.IO's may hold it open.
			const closed = new Promise<string>((resolve) => own.server.close(() => resolve("closed")));
			own.server.closeIdleConnections();
			await expect(Promise.race([closed, quietPeriod(3000).then(() => "still open")])).resolves.toBe("closed");

			const late = client(own.url, { cookie: ada.cookie });
			expect((await connectResult(late, 1500)).connected).toBe(false);
			late.close();
		}
	});
	describe("F7 rules 10-11: students watching a session", () => {
		const NOT_JOINED = PARTICIPANT_SOCKET_ERRORS.notJoined;
		const nowSeconds = () => Math.floor(Date.now() / 1000);

		/** Joins `session` through `r` as a browser with no cookie; the participant and the `name=value` cookie to send back. */
		async function join(r: Replica, joinCode: string, displayName = "Sam") {
			const res = await http(r).post("/api/participants").send({ joinCode, displayName });
			expect(res.status, res.text).toBe(201);
			const token = participantToken(res);
			expect(token, "no participant cookie").toBeDefined();
			return { ...participantSessionResponseSchema.parse(res.body), cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
		}

		async function student(r: Replica, cookie: string) {
			const w = await watcher(r.url, { cookie });
			watchers.push(w);
			return w;
		}

		/** A connected socket's student:watch ack, or "refused" if the handshake was: the two ways a socket can be turned away. */
		async function studentWatchOrRefusal(r: Replica, cookie: string): Promise<string> {
			const socket = client(r.url, { cookie });
			try {
				const result = await connectResult(socket);
				if (!result.connected) {
					return "refused";
				}
				const ack = watchSessionAckSchema.parse(await socket.timeout(3000).emitWithAck("student:watch"));
				return ack.ok ? "watching" : ack.error;
			} finally {
				socket.close();
			}
		}

		it("loads the F7 seams", () => {
			expect(participantSeamProblems()).toEqual([]);
		});

		it("rule 10: a student connects with only the cookie joining set, and student:watch acks the session's current state", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { questions: [q1], session } = await liveSession(single, ada);
			const opened = changed(await setCurrent(single, session.id, ada, q1.id));
			const sam = await join(single, session.joinCode);

			const bare = client(single.url, { cookie: sam.cookie, transports: ["websocket"] });
			try {
				expect(await connectResult(bare), "over WebSocket alone").toEqual({ connected: true });
			} finally {
				bare.close();
			}
			const w = await student(single, sam.cookie);
			const ack = watchSessionAckSchema.parse(await w.studentWatch());
			expect(ack.ok).toBe(true);
			expectExactState((ack as { state: unknown }).state, {
				sessionId: session.id,
				status: "live",
				currentQuestionId: q1.id,
				questionPhase: "open",
				answerRevealed: false,
				resultsShown: false,
				updatedAt: opened.updatedAt,
				qa: QA_CLOSED_DEFAULT,
			});
		});

		it("rule 10: the student hears opening, closing and ending made through the REST routes", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { questions: [q1, q2], session } = await liveSession(single, ada);
			const sam = await join(single, session.joinCode);
			const w = await student(single, sam.cookie);
			expect((await w.studentWatch()).ok).toBe(true);

			const steps: [() => ReturnType<typeof end>, Omit<SessionState, "updatedAt">][] = [
				[
					() => setCurrent(single, session.id, ada, q1.id),
					{ sessionId: session.id, status: "live", currentQuestionId: q1.id, questionPhase: "open", answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
				[
					() => setCurrent(single, session.id, ada, q2.id),
					{ sessionId: session.id, status: "live", currentQuestionId: q2.id, questionPhase: "open", answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
				[
					() => setCurrent(single, session.id, ada, null),
					{ sessionId: session.id, status: "live", currentQuestionId: null, questionPhase: null, answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
				[
					() => end(single, session.id, ada),
					{ sessionId: session.id, status: "ended", currentQuestionId: null, questionPhase: null, answerRevealed: false, resultsShown: false, qa: QA_CLOSED_DEFAULT },
				],
			];
			for (const [change, expected] of steps) {
				const next = w.nextState();
				const after = changed(await change());
				expectExactState(await next, { ...expected, updatedAt: after.updatedAt });
			}
		});

		it("rule 10: a student on one replica hears changes made through the other, through Valkey, alongside the instructor", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const { questions: [q1], session } = await liveSession(left, ada);
			const sam = await join(left, session.joinCode);
			const onRight = await student(right, sam.cookie);
			const onLeft = await student(left, sam.cookie);
			const instructor = await watching(left, ada);
			expect((await onRight.studentWatch()).ok).toBe(true);
			expect((await onLeft.studentWatch()).ok).toBe(true);
			expect((await instructor.watch(session.id)).ok).toBe(true);

			let pending = [onRight.nextState(), onLeft.nextState(), instructor.nextState()];
			const opened = changed(await setCurrent(left, session.id, ada, q1.id));
			for (const received of await Promise.all(pending)) {
				expectExactState(received, {
					sessionId: session.id,
					status: "live",
					currentQuestionId: q1.id,
					questionPhase: "open",
					answerRevealed: false,
					resultsShown: false,
					updatedAt: opened.updatedAt,
					qa: QA_CLOSED_DEFAULT,
				});
			}

			pending = [onRight.nextState(), onLeft.nextState(), instructor.nextState()];
			const ended = changed(await end(right, session.id, ada));
			for (const received of await Promise.all(pending)) {
				expectExactState(received, {
					sessionId: session.id,
					status: "ended",
					currentQuestionId: null,
					questionPhase: null,
					answerRevealed: false,
					resultsShown: false,
					updatedAt: ended.updatedAt,
					qa: QA_CLOSED_DEFAULT,
				});
			}
		});

		it("rule 10: a student hears only their own session", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const mine = await liveSession(left, ada);
			const other = await liveSession(left, ada);
			const sam = await join(left, mine.session.joinCode);
			const kim = await join(right, other.session.joinCode);
			const samWatching = await student(right, sam.cookie);
			const kimWatching = await student(right, kim.cookie);
			expect((await samWatching.studentWatch()).ok).toBe(true);
			expect((await kimWatching.studentWatch()).ok).toBe(true);

			const next = samWatching.nextState();
			expect((await setCurrent(left, mine.session.id, ada, mine.questions[0].id)).status).toBe(200);
			await next;
			await quietPeriod();
			expect(kimWatching.states).toEqual([]);
		});

		it("rule 10: after a reconnect, and once the session has ended, student:watch acks the state then", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { questions: [q1], session } = await liveSession(single, ada);
			const sam = await join(single, session.joinCode);
			const first = await student(single, sam.cookie);
			expect((await first.studentWatch()).ok).toBe(true);
			first.close();

			const opened = changed(await setCurrent(single, session.id, ada, q1.id));
			const again = await student(single, sam.cookie);
			expect(await again.studentWatch()).toEqual({
				ok: true,
				state: {
					sessionId: session.id,
					status: "live",
					currentQuestionId: q1.id,
					questionPhase: "open",
					answerRevealed: false,
					resultsShown: false,
					updatedAt: opened.updatedAt,
					qa: QA_CLOSED_DEFAULT,
				},
			});

			const ended = changed(await end(single, session.id, ada));
			const afterEnd = await student(right, sam.cookie);
			expect(await afterEnd.studentWatch()).toEqual({
				ok: true,
				state: {
					sessionId: session.id,
					status: "ended",
					currentQuestionId: null,
					questionPhase: null,
					answerRevealed: false,
					resultsShown: false,
					updatedAt: ended.updatedAt,
					qa: QA_CLOSED_DEFAULT,
				},
			});
		});

		it("rule 11: a student's session:watch acks NOT_SIGNED_IN, even for their own session, and joins no room by it", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { questions: [q1], session } = await liveSession(single, ada);
			const sam = await join(single, session.joinCode);
			const w = await student(single, sam.cookie);

			expect(await w.watch(session.id)).toEqual({ ok: false, error: SESSION_SOCKET_ERRORS.notSignedIn });
			expect((await setCurrent(single, session.id, ada, q1.id)).status).toBe(200);
			await quietPeriod();
			expect(w.states, "session:watch joined no room").toEqual([]);
		});

		it("rule 11: student:watch acks notJoined on an instructor's socket without a participant cookie", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { session } = await liveSession(single, ada);
			const w = await watching(single, ada);

			expect(await w.studentWatch()).toEqual({ ok: false, error: NOT_JOINED });
			expect((await w.watch(session.id)).ok).toBe(true);
		});

		it("rule 11: once the participant is deleted, a connected student is acked notJoined and a new socket is turned away", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { session } = await liveSession(single, ada);
			const sam = await join(single, session.joinCode);
			const kim = await join(single, session.joinCode, "Kim");
			const w = await student(single, sam.cookie);
			expect((await w.studentWatch()).ok).toBe(true);

			await postgres.db.delete(participants).where(eq(participants.id, sam.participant.id));

			expect(await w.studentWatch()).toEqual({ ok: false, error: NOT_JOINED });
			expect(["refused", NOT_JOINED]).toContain(await studentWatchOrRefusal(single, sam.cookie));
			expect(await studentWatchOrRefusal(single, kim.cookie), "another participant is unaffected").toBe("watching");
		});

		it("rule 11: a signed token pairing a real participant with another real session is turned away", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const mine = await liveSession(single, ada);
			const other = await liveSession(single, ada);
			const sam = await join(single, mine.session.joinCode);
			const crossed = mintToken({ p: sam.participant.id, s: other.session.id, e: nowSeconds() + 3600 }, TEST_PARTICIPANT_TOKEN.secret);

			expect(await studentWatchOrRefusal(single, sam.cookie)).toBe("watching");
			expect(["refused", NOT_JOINED]).toContain(await studentWatchOrRefusal(single, `${PARTICIPANT_COOKIE_NAME}=${crossed}`));
		});

		it("an instructor whose browser also holds a participant cookie keeps session:watch, and hears changes", async () => {
			const ada = await signIn(single.app, oidc, "Ada");
			const { questions: [q1], session } = await liveSession(single, ada);
			const sam = await join(single, session.joinCode);
			const both = await watcher(single.url, { cookie: `${ada.cookie}; ${sam.cookie}` });
			watchers.push(both);

			expect(await both.watch(session.id)).toEqual({
				ok: true,
				state: {
					sessionId: session.id,
					status: "live",
					currentQuestionId: null,
					questionPhase: null,
					answerRevealed: false,
					resultsShown: false,
					updatedAt: session.updatedAt,
					qa: QA_CLOSED_DEFAULT,
				},
			});
			expect((await both.studentWatch()).ok, "and may student:watch the session the token is for").toBe(true);
			const next = both.nextState();
			const opened = changed(await setCurrent(single, session.id, ada, q1.id));
			expectExactState(await next, {
				sessionId: session.id,
				status: "live",
				currentQuestionId: q1.id,
				questionPhase: "open",
				answerRevealed: false,
				resultsShown: false,
				updatedAt: opened.updatedAt,
				qa: QA_CLOSED_DEFAULT,
			});
		});

		it("a message to the instructor room reaches the instructor on the other replica and no student, through Valkey", async () => {
			const ada = await signIn(left.app, oidc, "Ada");
			const { session } = await liveSession(left, ada);
			const sam = await join(left, session.joinCode);
			const instructor = await watching(left, ada);
			const studentOnLeft = await student(left, sam.cookie);
			const studentOnRight = await student(right, sam.cookie);
			expect((await instructor.watch(session.id)).ok).toBe(true);
			expect((await studentOnLeft.studentWatch()).ok).toBe(true);
			expect((await studentOnRight.studentWatch()).ok).toBe(true);

			const forInstructors = {
				sessionId: session.id,
				status: "live",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				resultsShown: false,
				updatedAt: "2026-11-19T21:00:00.000Z",
				qa: QA_CLOSED_DEFAULT,
			} as const;
			const next = instructor.nextState();
			(right.realtime as unknown as SourceRealtime).toInstructors(session.id, "session:state", forInstructors);
			expect(await next).toEqual(forInstructors);
			await quietPeriod();
			expect(studentOnLeft.states).toEqual([]);
			expect(studentOnRight.states).toEqual([]);
		});
	});
});
