import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import {
	collectionResponseSchema,
	errorResponseSchema,
	participantSessionResponseSchema,
	type QuestionEnvelope as Question,
	sessionResponseSchema,
	sessionStateSchema,
	type Session,
	type SessionState,
	watchSessionAckSchema,
} from "@engageed/shared";
import { SESSION_ENDED, SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createFakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import {
	http,
	loadLiveSessionSeams,
	type LiveSessionSeams,
	quietPeriod,
	type Replica,
	startReplica,
	watcher,
	type Watcher,
} from "../../support/live-sessions";
import { loadParticipantSeams, PARTICIPANT_COOKIE_NAME, type ParticipantSeams, participantToken } from "../../support/participants";
import { createQuestion, mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F19 "presenter view", slice results-shown (criterion 3
// as the API serves it, and criterion 8's toggle), written from ADR-017 and
// the shared contract before any implementation. PUT
// /api/sessions/:sessionId/results-shown, naming a question and saying
// whether results are shown, says whether the session's projectors show the
// class's results of the question on screen. It names the question as
// revealing an answer does, so a stale page gets a 409; putting a question on screen (another, or the same one
// again, as a reopen clears a reveal) or clearing the screen hides the
// results again; close and reveal leave them as they are. resultsShown
// travels in the session, in session:state and in the participant's session,
// as a student may know it.
//
// Two replicas share Socket.IO through the Redis adapter, so a change made
// through one reaches the watchers of the other. Skipped when Postgres or
// Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("presenter results toggle acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const NOT_SIGNED_IN = "Not signed in.";

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** Status, type and body of a response, for proving two 404s are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

/**
 * The session a change or read answered with, strict to the contract, after
 * checking that it says whether results are shown, and that they are never
 * shown with nothing on screen.
 */
function parsedSession(res: Response, status = 200): Session {
	expect(res.status, res.text).toBe(status);
	expect(typeof res.body?.session?.resultsShown, `resultsShown in ${res.text}`).toBe("boolean");
	const session = sessionResponseSchema.strict().parse(res.body).session;
	if (session.resultsShown) {
		expect(session.currentQuestionId, "results shown only with a question on screen").not.toBeNull();
	}
	return session;
}

/** The payload is exactly the contract's state: these eight keys and nothing else. */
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

/** The state watchers must be told for a session a change answered with. */
const stateOf = (session: Session): SessionState => ({
	sessionId: session.id,
	status: session.status,
	currentQuestionId: session.currentQuestionId,
	questionPhase: session.questionPhase,
	answerRevealed: session.answerRevealed,
	resultsShown: session.resultsShown,
	updatedAt: session.updatedAt,
	// The Q&A state of F18: these sessions' questions are never a Q&A slot.
	qa: { open: session.qa.enabled && session.status === "live", slot: false, perMinute: session.qa.perMinute },
});

describe.skipIf(!reachable)("presenter results toggle acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-results-shown:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	let redis: Redis;
	let left: Replica;
	let right: Replica;

	/** One API replica with the Redis adapter and students' sockets, as the realtime spec builds it. */
	const socketReplica = async () => {
		const startedReplica = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			realtimeRedis: true,
			participants: participantSeams,
		});
		replicas.push(startedReplica);
		return startedReplica;
	};

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-results-shown-check");
		connections.push(redis);
		left = await socketReplica();
		right = await socketReplica();
	});

	afterEach(() => {
		for (const held of watchers.splice(0)) {
			held.close();
		}
	});

	afterAll(async () => {
		await Promise.all(replicas.map((running) => running.close()));
		const keys = await redis.keys(`${keyPrefix}*`);
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit().catch(() => undefined)));
		await postgres?.close();
		await database?.drop();
	});

	/**
	 * The question each session was last asked to put on screen, as the
	 * instructor's page would name it. A session that never showed one gets an
	 * id it does not hold.
	 */
	const onScreen = new Map<string, string | null>();
	const shownOn = (sessionId: string) => onScreen.get(sessionId) ?? randomUUID();
	/** An object body with the question on screen named first, unless it names one itself; any other body as it is. */
	const naming = (sessionId: string, body: unknown) =>
		typeof body === "object" && body !== null && !Array.isArray(body) ? { questionId: shownOn(sessionId), ...body } : body;

	const resultsShownPath = (sessionId: string) => `/api/sessions/${sessionId}/results-shown`;
	const setShown = (target: Replica, sessionId: string, who: SignedInInstructor, body: unknown = { shown: true }) =>
		http(target).put(resultsShownPath(sessionId)).set("Cookie", who.cookie).send(naming(sessionId, body) as object);
	const closeQuestion = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send({ questionId: shownOn(sessionId) });
	const setRevealed = (target: Replica, sessionId: string, who: SignedInInstructor, revealed: boolean) =>
		http(target).put(`/api/sessions/${sessionId}/answer-revealed`).set("Cookie", who.cookie).send({ questionId: shownOn(sessionId), revealed });
	const setCurrent = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) => {
		onScreen.set(sessionId, questionId);
		return http(target).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	};
	const end = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});
	const read = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).get(`/api/sessions/${sessionId}`).set("Cookie", who.cookie);

	const instructor = (name: string) => signIn(left.app, oidc, name);

	/** A live session of a new collection of `who`'s with two MCQs, the first on screen unless `open` is false. */
	async function started(who: SignedInInstructor, { open = true, title = "Week 12" }: { open?: boolean; title?: string } = {}) {
		const res = await http(left).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: Question[] = [];
		for (const prompt of ["Which is a vector?", "Which is a scalar?"]) {
			questions.push(await createQuestion(left.app, who, collection.id, mcqInput(prompt, 3)));
		}
		// Set up without parsedSession's check, so each test fails on what it is about.
		const startRes = await http(left).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		expect(startRes.status, startRes.text).toBe(201);
		let session = sessionResponseSchema.parse(startRes.body).session;
		if (open) {
			const openRes = await setCurrent(left, session.id, who, questions[0].id);
			expect(openRes.status, openRes.text).toBe(200);
			session = sessionResponseSchema.parse(openRes.body).session;
		}
		return { questions, session };
	}

	/** Shows (or, with false, hides) the results of the question on screen and expects 200; the session it answers with. */
	async function shown(target: Replica, sessionId: string, who: SignedInInstructor, value = true) {
		return parsedSession(await setShown(target, sessionId, who, { shown: value }));
	}

	/** Joins `session` as `name`; the session the student sees and the cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam") {
		const res = await http(left).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		return { ...participantSessionResponseSchema.strict().parse(res.body), cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
	}

	/** The session a participant sees through GET /api/participants/me. */
	async function mine(target: Replica, cookie: string) {
		const res = await http(target).get("/api/participants/me").set("Cookie", cookie);
		expect(res.status, res.text).toBe(200);
		return participantSessionResponseSchema.strict().parse(res.body).session;
	}

	async function watching(target: Replica, cookie: string) {
		const socket = await watcher(target.url, { cookie });
		watchers.push(socket);
		return socket;
	}

	describe("criterion 3: PUT /api/sessions/:sessionId/results-shown", () => {
		it("starts hidden: a new session, and the question it puts on screen", async () => {
			const ada = await instructor("Ada");
			const { questions, session: blank } = await started(ada, { open: false });

			expect(blank.resultsShown).toBe(false);
			const opened = parsedSession(await setCurrent(left, blank.id, ada, questions[0].id));
			expect(opened).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "open", resultsShown: false });
		});

		it("shows the open question's results, 200 { session } with resultsShown true and updatedAt moved on, then hides them again", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			const showing = await shown(right, session.id, ada, true);

			expect(showing).toEqual({ ...session, resultsShown: true, updatedAt: showing.updatedAt });
			expect(Date.parse(showing.updatedAt)).toBeGreaterThan(Date.parse(session.updatedAt));
			expect(parsedSession(await read(left, session.id, ada))).toEqual(showing);

			const hidden = await shown(left, session.id, ada, false);

			expect(hidden).toEqual({ ...session, resultsShown: false, updatedAt: hidden.updatedAt });
			expect(Date.parse(hidden.updatedAt)).toBeGreaterThan(Date.parse(showing.updatedAt));
			expect(parsedSession(await read(right, session.id, ada))).toEqual(hidden);
		});

		it("shows the results of a closed question, and of one whose answer is revealed, leaving the phase and the reveal as they are", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const closed = parsedSession(await closeQuestion(left, session.id, ada));

			const showingClosed = await shown(left, session.id, ada, true);
			expect(showingClosed).toEqual({ ...closed, resultsShown: true, updatedAt: showingClosed.updatedAt });

			const revealed = parsedSession(await setRevealed(left, session.id, ada, true));
			const hiddenRevealed = await shown(right, session.id, ada, false);
			expect(hiddenRevealed).toEqual({ ...revealed, resultsShown: false, updatedAt: hiddenRevealed.updatedAt });
			expect(hiddenRevealed).toMatchObject({ questionPhase: "closed", answerRevealed: true });
		});

		it("answers 200 with the session to showing results already shown and hiding results already hidden", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			expect(await shown(left, session.id, ada, false)).toMatchObject({ resultsShown: false });
			await shown(left, session.id, ada, true);
			expect(await shown(right, session.id, ada, true)).toMatchObject({ resultsShown: true });
			expect(parsedSession(await read(left, session.id, ada))).toMatchObject({ resultsShown: true });
		});

		it("answers 409 { error } for a question that is not on screen, another of the collection or an unknown one, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const showing = await shown(left, session.id, ada, true);

			for (const questionId of [questions[1].id, randomUUID()]) {
				for (const value of [true, false]) {
					expectJsonError(await setShown(left, session.id, ada, { questionId, shown: value }), 409);
				}
			}
			expect(parsedSession(await read(right, session.id, ada))).toEqual(showing);
		});

		it("answers 409 { error } from a stale page naming the question that was on screen before another replaced it", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const next = parsedSession(await setCurrent(left, session.id, ada, questions[1].id));

			expectJsonError(await setShown(right, session.id, ada, { questionId: questions[0].id, shown: true }), 409);
			expect(parsedSession(await read(left, session.id, ada))).toEqual(next);
		});

		it("answers 409 { error } with nothing on screen, before any question opens and after one is cleared, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada, { open: false });

			for (const value of [true, false]) {
				expectJsonError(await setShown(left, session.id, ada, { questionId: questions[0].id, shown: value }), 409);
			}
			expect(parsedSession(await read(left, session.id, ada))).toEqual(session);

			parsedSession(await setCurrent(left, session.id, ada, questions[0].id));
			const cleared = parsedSession(await setCurrent(left, session.id, ada, null));
			for (const value of [true, false]) {
				expectJsonError(await setShown(right, session.id, ada, { questionId: questions[0].id, shown: value }), 409);
			}
			expect(parsedSession(await read(left, session.id, ada))).toEqual(cleared);
		});

		it("answers 409 'This session has ended.' for an ended session, even one ended with its results shown, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await shown(left, session.id, ada, true);
			const ended = parsedSession(await end(left, session.id, ada));

			for (const value of [true, false]) {
				expectJsonError(await setShown(right, session.id, ada, { questionId: questions[0].id, shown: value }), 409, SESSION_ENDED);
			}
			expect(parsedSession(await read(left, session.id, ada))).toEqual(ended);
		});

		it("answers 400 { error } to a body without a boolean shown or the question's UUID, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			for (const body of [{}, { shown: "true" }, { shown: 1 }, { shown: null }, { show: true }, { revealed: true }, []]) {
				expectJsonError(await setShown(left, session.id, ada, body), 400);
			}
			// Sent as raw JSON, as the helper names the question on screen: supertest sends a bare string as a form, which the guard refuses with 415.
			for (const rawBody of ["null", "true", '"shown"', '{"shown":true}', '{"questionId":"not-a-uuid","shown":true}']) {
				const res = await http(left)
					.put(resultsShownPath(session.id))
					.set("Cookie", ada.cookie)
					.set("Content-Type", "application/json")
					.send(rawBody);
				expectJsonError(res, 400);
			}
			expect(parsedSession(await read(right, session.id, ada))).toEqual(session);
		});

		it("answers 401 'Not signed in.' signed out and to a participant's cookie, and 415 to a body that is not JSON, while the owner's own request succeeds", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			const url = resultsShownPath(session.id);
			const body = { questionId: questions[0].id, shown: true };

			const signedOut = await http(left).put(url).send(body);
			const asParticipant = await http(left).put(url).set("Cookie", sam.cookie).send(body);
			const notJson = await http(left).put(url).set("Cookie", ada.cookie).set("Content-Type", "text/plain").send(JSON.stringify(body));

			expectJsonError(signedOut, 401, NOT_SIGNED_IN);
			expectJsonError(asParticipant, 401, NOT_SIGNED_IN);
			expectJsonError(notJson, 415);
			expect(parsedSession(await read(left, session.id, ada))).toEqual(session);
			expect(await mine(left, sam.cookie)).toMatchObject({ resultsShown: false });
			// The refusals above are the guard's, not a missing route's: the owner's own request goes through.
			expect(await shown(left, session.id, ada, true)).toMatchObject({ resultsShown: true });
		});

		it("answers with Cache-Control: no-store, like the other session routes", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			const res = await setShown(left, session.id, ada, { shown: true });

			expect(res.status, res.text).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
		});
	});

	describe("criterion 3: moving on hides the results again; close and reveal leave them", () => {
		it("opens another question with its results hidden in place of one whose results were shown", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await shown(left, session.id, ada, true);

			const next = parsedSession(await setCurrent(right, session.id, ada, questions[1].id));

			expect(next).toMatchObject({ currentQuestionId: questions[1].id, questionPhase: "open", resultsShown: false });
			expect(parsedSession(await read(left, session.id, ada))).toEqual(next);
		});

		it("puts the same question back on screen with its results hidden, open or closed before, as a reopen hides a revealed answer", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await shown(left, session.id, ada, true);

			const again = parsedSession(await setCurrent(left, session.id, ada, questions[0].id));
			expect(again).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "open", resultsShown: false });

			await shown(left, session.id, ada, true);
			parsedSession(await closeQuestion(left, session.id, ada));
			const reopened = parsedSession(await setCurrent(right, session.id, ada, questions[0].id));
			expect(reopened).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "open", answerRevealed: false, resultsShown: false });
		});

		it("clears the screen with the results hidden", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			await shown(left, session.id, ada, true);

			const cleared = parsedSession(await setCurrent(left, session.id, ada, null));

			expect(cleared).toMatchObject({ status: "live", currentQuestionId: null, questionPhase: null, resultsShown: false });
		});

		it("ends a session whose results are shown with them hidden, as ending clears the screen", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			await shown(left, session.id, ada, true);

			const ended = parsedSession(await end(right, session.id, ada));

			expect(ended).toMatchObject({ status: "ended", currentQuestionId: null, questionPhase: null, resultsShown: false });
			expect(await mine(left, sam.cookie)).toMatchObject({ status: "ended", resultsShown: false });
		});

		it("keeps the results shown when the question closes, when its answer is revealed and when it is hidden", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			await shown(left, session.id, ada, true);

			expect(parsedSession(await closeQuestion(right, session.id, ada))).toMatchObject({ questionPhase: "closed", resultsShown: true });
			expect(parsedSession(await setRevealed(left, session.id, ada, true))).toMatchObject({ answerRevealed: true, resultsShown: true });
			expect(parsedSession(await setRevealed(right, session.id, ada, false))).toMatchObject({ answerRevealed: false, resultsShown: true });
		});

		it("keeps the results hidden when the question closes and when its answer is revealed", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			await shown(left, session.id, ada, true);
			await shown(left, session.id, ada, false);

			expect(parsedSession(await closeQuestion(left, session.id, ada))).toMatchObject({ questionPhase: "closed", resultsShown: false });
			expect(parsedSession(await setRevealed(left, session.id, ada, true))).toMatchObject({ answerRevealed: true, resultsShown: false });
		});
	});

	describe("criterion 8: another instructor cannot show or hide the results", () => {
		it("gives B the missing-session 404 for showing A's results, identical to an unknown or malformed session, and A's session is unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions, session } = await started(ada);
			const body = { questionId: questions[0].id, shown: true };

			const theirs = await setShown(right, session.id, bob, body);
			const unknown = await setShown(right, randomUUID(), bob, body);
			const malformed = await setShown(right, "abc", bob, body);

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(snapshot(malformed)).toEqual(snapshot(unknown));
			expect(parsedSession(await read(left, session.id, ada))).toEqual(session);
		});

		it("gives B the same 404 for hiding A's shown results, and they stay shown", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions, session } = await started(ada);
			const showing = await shown(left, session.id, ada, true);
			const body = { questionId: questions[0].id, shown: false };

			const theirs = await setShown(left, session.id, bob, body);
			const unknown = await setShown(left, randomUUID(), bob, body);

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(parsedSession(await read(right, session.id, ada))).toEqual(showing);
		});

		it("gives B 404, not 409, for A's session with nothing on screen, A's ended session and a question not on screen", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const open = await started(ada, { title: "Open" });
			const blank = await started(ada, { open: false, title: "Blank" });
			const finished = await started(ada, { title: "Finished" });
			parsedSession(await end(left, finished.session.id, ada));
			const unknown = await setShown(left, randomUUID(), bob, { questionId: open.questions[0].id, shown: true });

			for (const { questions, session } of [open, blank, finished]) {
				const res = await setShown(left, session.id, bob, { questionId: questions[0].id, shown: true });
				expectJsonError(res, 404, SESSION_NOT_FOUND);
				expect(snapshot(res)).toEqual(snapshot(unknown));
			}
			const notOnScreen = await setShown(left, open.session.id, bob, { questionId: open.questions[1].id, shown: true });
			expect(snapshot(notOnScreen)).toEqual(snapshot(unknown));
			expect(parsedSession(await read(left, open.session.id, ada))).toEqual(open.session);
			expect(parsedSession(await read(left, blank.session.id, ada))).toEqual(blank.session);
		});
	});

	describe("criterion 3: resultsShown travels wherever the session's state does", () => {
		it("tells instructors and students on both replicas when results are shown and hidden, through Valkey, with exactly the seven keys", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			const studentLeft = await watching(left, sam.cookie);
			const studentRight = await watching(right, sam.cookie);
			const instructorLeft = await watching(left, ada.cookie);
			const instructorRight = await watching(right, ada.cookie);
			expect((await studentLeft.studentWatch()).ok).toBe(true);
			expect((await studentRight.studentWatch()).ok).toBe(true);
			expect((await instructorLeft.watch(session.id)).ok).toBe(true);
			expect((await instructorRight.watch(session.id)).ok).toBe(true);
			const everyone = [studentLeft, studentRight, instructorLeft, instructorRight];

			for (const value of [true, false]) {
				const pending = everyone.map((socket) => socket.nextState());
				const after = await shown(right, session.id, ada, value);
				for (const received of await Promise.all(pending)) {
					expectExactState(received, {
						sessionId: session.id,
						status: "live",
						currentQuestionId: questions[0].id,
						questionPhase: "open",
						answerRevealed: false,
						resultsShown: value,
						updatedAt: after.updatedAt,
						qa: { open: false, slot: false, perMinute: 5 },
					});
				}
			}
		});

		it("pushes resultsShown false when another question goes on screen, and true through a close while shown", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			const student = await watching(right, sam.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			let pending = student.nextState();
			await shown(left, session.id, ada, true);
			await pending;

			pending = student.nextState();
			const closed = parsedSession(await closeQuestion(left, session.id, ada));
			const afterClose = await pending;
			expectExactState(afterClose, stateOf(closed));
			expect(afterClose).toMatchObject({ questionPhase: "closed", resultsShown: true });

			pending = student.nextState();
			const next = parsedSession(await setCurrent(left, session.id, ada, questions[1].id));
			const afterNext = await pending;
			expectExactState(afterNext, stateOf(next));
			expect(afterNext).toMatchObject({ currentQuestionId: questions[1].id, resultsShown: false });
		});

		it("carries resultsShown in the acks of session:watch and student:watch made after results are shown", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			const showing = await shown(left, session.id, ada, true);
			const teacher = await watching(right, ada.cookie);
			const student = await watching(right, sam.cookie);

			const teacherAck = watchSessionAckSchema.parse(await teacher.watch(session.id));
			const studentAck = watchSessionAckSchema.parse(await student.studentWatch());

			for (const ack of [teacherAck, studentAck]) {
				expect(ack.ok).toBe(true);
				if (ack.ok) {
					expectExactState(ack.state, stateOf(showing));
				}
			}
		});

		it("carries resultsShown in GET /api/participants/me as results are shown and hidden, and in the body of joining", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			expect(sam.session.resultsShown).toBe(false);

			const showing = await shown(left, session.id, ada, true);
			expect(await mine(right, sam.cookie)).toMatchObject({ resultsShown: true, updatedAt: showing.updatedAt });
			const lee = await joined(session, "Lee");
			expect(lee.session.resultsShown).toBe(true);

			const hidden = await shown(right, session.id, ada, false);
			expect(await mine(left, sam.cookie)).toMatchObject({ resultsShown: false, updatedAt: hidden.updatedAt });
		});

		it("pushes nothing for a refused toggle: another instructor's, a body without a boolean, or one naming a question not on screen", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			const student = await watching(right, sam.cookie);
			const teacher = await watching(left, ada.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			expect((await teacher.watch(session.id)).ok).toBe(true);

			expect((await setShown(right, session.id, bob, { shown: true })).status).toBe(404);
			expect((await setShown(left, session.id, ada, { shown: "yes" })).status).toBe(400);
			expect((await setShown(left, session.id, ada, { questionId: questions[1].id, shown: true })).status).toBe(409);
			const pending = [student.nextState(), teacher.nextState()];
			const showing = await shown(left, session.id, ada, true);
			await Promise.all(pending);
			await quietPeriod();

			expect(student.states).toHaveLength(1);
			expect(teacher.states).toHaveLength(1);
			expectExactState(student.states[0], stateOf(showing));
		});
	});
});
