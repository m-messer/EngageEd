import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { z } from "zod";
import {
	collectionResponseSchema,
	errorResponseSchema,
	type ParticipantSession,
	participantSessionResponseSchema,
	QA_PER_MINUTE_DEFAULT,
	QA_PER_MINUTE_MAX,
	QA_PER_MINUTE_MIN,
	type QuestionEnvelope as Question,
	type Session,
	type SessionQaSettings,
	type SessionQaState,
	sessionSchema,
	type SessionState,
	sessionStateSchema,
	setSessionQaRequestSchema,
	watchSessionAckSchema,
} from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import { type NewSession, sessions, touchUpdatedAt } from "@engageed/db";
import { SESSION_ENDED, SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { driverError } from "../../../src/services/pg-errors";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createFakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import {
	http,
	loadLiveSessionSeams,
	type LiveSessionSeams,
	quietPeriod,
	randomJoinCode,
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

// Acceptance tests for F18 "Q&A", api-settings slice (criterion 1), written
// from the acceptance criteria and packages/shared/src/qa.ts before any
// implementation. On a live session its owner switches Q&A on or off and sets
// the questions a student may ask a minute with PUT
// /api/sessions/:sessionId/qa; the instructor's session carries the settings
// as `qa`, and every session:state, and so every participant's session,
// carries the Q&A state everyone watching is told.
//
// In this slice the state's `open` is true exactly while Q&A is switched on
// and the session is live. Its `slot` says whether the question on screen is
// a Q&A slot, which a later slice adds, so here it is always false; these
// tests do not check slot behaviour beyond that.
//
// The storage tests write the new columns, sessions.qa_enabled and
// sessions.qa_per_minute, through Drizzle as `qaEnabled` and `qaPerMinute`;
// until the schema has them the writes are cast past the types and Drizzle
// leaves them out, so the checks fail on behaviour.
//
// Two replicas share Postgres and Socket.IO through the Redis adapter, each
// serving instructors' and students' sockets. Skipped when Postgres or
// Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("Q&A settings acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const NOT_SIGNED_IN = "Not signed in.";
const NOT_A_JSON_OBJECT = "The request body must be a JSON object.";
/** Postgres check_violation and not_null_violation. */
const CHECK_VIOLATION = "23514";
const NOT_NULL_VIOLATION = "23502";

/** What a new session's settings are. */
const DEFAULT_SETTINGS: SessionQaSettings = { enabled: false, perMinute: QA_PER_MINUTE_DEFAULT };

/** The instructor's session with its Q&A settings, as the contract defines it. */
type SessionWithQa = Session & { qa?: SessionQaSettings };
/** A session state with the Q&A state, as the contract defines it. */
type StateWithQa = SessionState & { qa?: SessionQaState };
/** A participant's session with the Q&A state, as the contract defines it. */
type ParticipantSessionWithQa = ParticipantSession & { qa?: SessionQaState };

/** The shared response schema, strict at every level: a column name or any other extra field fails. */
const strictSessionResponse = z.object({ session: sessionSchema.strict() }).strict();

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

/** The session a change or read answered with, strict to the contract. */
function parsedSession(res: Response, status = 200): SessionWithQa {
	expect(res.status, res.text).toBe(status);
	return strictSessionResponse.parse(res.body).session as SessionWithQa;
}

/** The message the contract's schema gives for a body it refuses. */
function schemaMessage(body: unknown): string {
	const parsed = setSessionQaRequestSchema.safeParse(body);
	if (parsed.success) {
		throw new Error(`the contract takes ${JSON.stringify(body)}`);
	}
	return parsed.error.issues[0].message;
}

/** The Q&A state everyone watching is told of a session with these settings, in this slice. */
function qaStateOf(session: SessionWithQa): SessionQaState {
	return {
		open: session.qa?.enabled === true && session.status === "live",
		slot: false,
		perMinute: session.qa?.perMinute ?? Number.NaN,
	};
}

/** The state watchers must be told for a session a change answered with. */
const stateOf = (session: SessionWithQa): StateWithQa => ({
	sessionId: session.id,
	status: session.status,
	currentQuestionId: session.currentQuestionId,
	questionPhase: session.questionPhase,
	answerRevealed: session.answerRevealed,
	resultsShown: session.resultsShown,
	updatedAt: session.updatedAt,
	qa: qaStateOf(session),
});

/** The payload is exactly the contract's state, qa included, and equals the state expected. */
function expectExactState(received: unknown, expected: StateWithQa) {
	expect(sessionStateSchema.strict().parse(received)).toEqual(expected);
	expect(Object.keys((received as { qa?: object }).qa ?? {}).sort()).toEqual(["open", "perMinute", "slot"]);
}

describe.skipIf(!reachable)("Q&A settings acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-qa-settings:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	let redis: Redis;
	let one: Replica;
	let two: Replica;

	/** One API replica with the participant routes, students' sockets and the Redis adapter. */
	const replica = async () => {
		const started = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			realtimeRedis: true,
			participants: participantSeams,
		});
		replicas.push(started);
		return started;
	};

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-qa-settings-check");
		connections.push(redis);
		one = await replica();
		two = await replica();
	});

	afterEach(() => {
		for (const held of watchers.splice(0)) {
			held.close();
		}
	});

	afterAll(async () => {
		await Promise.all(replicas.map((running) => running.close()));
		const keys = redis ? await redis.keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit().catch(() => undefined)));
		await postgres?.close();
		await database?.drop();
	});

	// REST calls, each through whichever replica is given.
	const setQa = (target: Replica, sessionId: string, who: SignedInInstructor, body: unknown) =>
		http(target).put(`/api/sessions/${sessionId}/qa`).set("Cookie", who.cookie).send(body as object);
	const read = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).get(`/api/sessions/${sessionId}`).set("Cookie", who.cookie);
	const setCurrent = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(target).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const closeQuestion = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string) =>
		http(target).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send({ questionId });
	const end = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});
	const start = (target: Replica, collectionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/collections/${collectionId}/sessions`).set("Cookie", who.cookie).send({});
	const me = (target: Replica, cookie: string) => http(target).get("/api/participants/me").set("Cookie", cookie);

	const instructor = (name: string) => signIn(one.app, oidc, name);

	/** A live session of a new collection of `who`'s with two MCQs, nothing on screen. */
	async function started(who: SignedInInstructor, { title = "Week 18", through = one }: { title?: string; through?: Replica } = {}) {
		const res = await http(through).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: McqQuestion[] = [];
		for (const prompt of ["Which is a vector?", "Which is a scalar?"]) {
			questions.push((await createQuestion(through.app, who, collection.id, mcqInput(prompt, 3))) as Question as McqQuestion);
		}
		const session = parsedSession(await start(through, collection.id, who), 201);
		return { collection, questions, session };
	}

	/** Sets the session's Q&A and expects 200; the session it answers with. */
	async function changed(target: Replica, sessionId: string, who: SignedInInstructor, settings: SessionQaSettings) {
		return parsedSession(await setQa(target, sessionId, who, settings));
	}

	/** Joins `session` through `target` as `name`; what joining answered and the cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam", target: Replica = one) {
		const res = await http(target).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		const body = participantSessionResponseSchema.strict().parse(res.body);
		return { session: body.session as ParticipantSessionWithQa, cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
	}

	/** The session a participant sees through GET /api/participants/me. */
	async function mine(target: Replica, cookie: string): Promise<ParticipantSessionWithQa> {
		const res = await me(target, cookie);
		expect(res.status, res.text).toBe(200);
		return participantSessionResponseSchema.strict().parse(res.body).session as ParticipantSessionWithQa;
	}

	async function watching(target: Replica, cookie: string) {
		const socket = await watcher(target.url, { cookie });
		watchers.push(socket);
		return socket;
	}

	/** Every column of a session's row, through Drizzle, for "unchanged" comparisons and the new columns. */
	const sessionRow = async (sessionId: string) =>
		(await postgres.db.select().from(sessions).where(eq(sessions.id, sessionId)))[0] as Record<string, unknown> | undefined;
	/** Every session row of a collection, oldest first. */
	const sessionRowsOf = (collectionId: string) =>
		postgres.db.select().from(sessions).where(eq(sessions.collectionId, collectionId)).orderBy(asc(sessions.createdAt));

	describe("criterion 1: a new session starts with Q&A off and 5 questions a minute", () => {
		it("answers the start, GET /api/sessions/:id and the participant's join and GET /me with those defaults", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			expect(session.qa).toEqual(DEFAULT_SETTINGS);
			expect(parsedSession(await read(two, session.id, ada)).qa).toEqual(DEFAULT_SETTINGS);
			const sam = await joined(session, "Sam", two);
			expect(sam.session.qa).toEqual({ open: false, slot: false, perMinute: QA_PER_MINUTE_DEFAULT });
			expect((await mine(one, sam.cookie)).qa).toEqual({ open: false, slot: false, perMinute: QA_PER_MINUTE_DEFAULT });
		});

		it("stores the defaults in the session's row", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			expect(await sessionRow(session.id)).toMatchObject({ qaEnabled: false, qaPerMinute: QA_PER_MINUTE_DEFAULT });
		});

		it("answers a second start of the live collection, 200, with the settings as they were last set", async () => {
			const ada = await instructor("Ada");
			const { collection, session } = await started(ada);
			const set = await changed(one, session.id, ada, { enabled: true, perMinute: 9 });

			const again = parsedSession(await start(two, collection.id, ada), 200);

			expect(again).toEqual(set);
			expect(again.qa).toEqual({ enabled: true, perMinute: 9 });
		});

		it("starts the next session of a collection with the defaults again, whatever the last one was set to", async () => {
			const ada = await instructor("Ada");
			const { collection, session } = await started(ada);
			await changed(one, session.id, ada, { enabled: true, perMinute: 20 });
			parsedSession(await end(one, session.id, ada));

			const next = parsedSession(await start(two, collection.id, ada), 201);

			expect(next.id).not.toBe(session.id);
			expect(next.qa).toEqual(DEFAULT_SETTINGS);
		});
	});

	describe("criterion 1: PUT /api/sessions/:sessionId/qa", () => {
		it("switches Q&A on, 200 { session } with qa set, nothing else changed but updatedAt, which moves on", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);

			const switchedOn = await changed(two, session.id, ada, { enabled: true, perMinute: QA_PER_MINUTE_DEFAULT });

			expect(switchedOn).toEqual({ ...session, qa: { enabled: true, perMinute: QA_PER_MINUTE_DEFAULT }, updatedAt: switchedOn.updatedAt });
			expect(Date.parse(switchedOn.updatedAt)).toBeGreaterThan(Date.parse(session.updatedAt));
			expect(parsedSession(await read(one, session.id, ada))).toEqual(switchedOn);
			expect(await mine(two, sam.cookie)).toMatchObject({
				updatedAt: switchedOn.updatedAt,
				qa: { open: true, slot: false, perMinute: QA_PER_MINUTE_DEFAULT },
			});
			expect(await sessionRow(session.id)).toMatchObject({ qaEnabled: true, qaPerMinute: QA_PER_MINUTE_DEFAULT });
		});

		it("switches Q&A off again, and the student's Q&A closes", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			const switchedOn = await changed(one, session.id, ada, { enabled: true, perMinute: 7 });

			const switchedOff = await changed(two, session.id, ada, { enabled: false, perMinute: 7 });

			expect(switchedOff).toEqual({ ...switchedOn, qa: { enabled: false, perMinute: 7 }, updatedAt: switchedOff.updatedAt });
			expect(Date.parse(switchedOff.updatedAt)).toBeGreaterThan(Date.parse(switchedOn.updatedAt));
			expect(parsedSession(await read(one, session.id, ada))).toEqual(switchedOff);
			expect((await mine(one, sam.cookie)).qa).toEqual({ open: false, slot: false, perMinute: 7 });
			expect(await sessionRow(session.id)).toMatchObject({ qaEnabled: false, qaPerMinute: 7 });
		});

		it("sets the limit from 1 to 30, with Q&A on or off, and students are told it", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);

			for (const settings of [
				{ enabled: false, perMinute: QA_PER_MINUTE_MIN },
				{ enabled: false, perMinute: QA_PER_MINUTE_MAX },
				{ enabled: true, perMinute: 12 },
				{ enabled: true, perMinute: QA_PER_MINUTE_MIN },
				{ enabled: false, perMinute: QA_PER_MINUTE_DEFAULT },
			]) {
				const after = await changed(one, session.id, ada, settings);
				expect(after.qa, JSON.stringify(settings)).toEqual(settings);
				expect(parsedSession(await read(two, session.id, ada)).qa).toEqual(settings);
				expect((await mine(two, sam.cookie)).qa).toEqual({ open: settings.enabled, slot: false, perMinute: settings.perMinute });
				expect(await sessionRow(session.id)).toMatchObject({ qaEnabled: settings.enabled, qaPerMinute: settings.perMinute });
			}
		});

		it("answers 200 to setting what is already set", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			expect((await changed(one, session.id, ada, DEFAULT_SETTINGS)).qa).toEqual(DEFAULT_SETTINGS);
			await changed(one, session.id, ada, { enabled: true, perMinute: 4 });
			expect((await changed(two, session.id, ada, { enabled: true, perMinute: 4 })).qa).toEqual({ enabled: true, perMinute: 4 });
		});

		it("leaves the question on screen as it is, open or closed", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			const opened = parsedSession(await setCurrent(one, session.id, ada, questions[0].id));

			const whileOpen = await changed(two, session.id, ada, { enabled: true, perMinute: 3 });
			expect(whileOpen).toEqual({ ...opened, qa: { enabled: true, perMinute: 3 }, updatedAt: whileOpen.updatedAt });

			const closed = parsedSession(await closeQuestion(one, session.id, ada, questions[0].id));
			expect(closed).toMatchObject({ currentQuestionId: questions[0].id, questionPhase: "closed", qa: { enabled: true, perMinute: 3 } });
			const whileClosed = await changed(one, session.id, ada, { enabled: false, perMinute: 3 });
			expect(whileClosed).toEqual({ ...closed, qa: { enabled: false, perMinute: 3 }, updatedAt: whileClosed.updatedAt });
		});

		it("keeps the settings through the session's other changes", async () => {
			const ada = await instructor("Ada");
			const { questions, session } = await started(ada);
			await changed(one, session.id, ada, { enabled: true, perMinute: 15 });

			expect(parsedSession(await setCurrent(two, session.id, ada, questions[1].id)).qa).toEqual({ enabled: true, perMinute: 15 });
			expect(parsedSession(await closeQuestion(one, session.id, ada, questions[1].id)).qa).toEqual({ enabled: true, perMinute: 15 });
			expect(parsedSession(await setCurrent(two, session.id, ada, null)).qa).toEqual({ enabled: true, perMinute: 15 });
		});

		it("answers with Cache-Control: no-store, like the other session routes", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			const res = await setQa(one, session.id, ada, { enabled: true, perMinute: 5 });

			expect(res.status, res.text).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
		});
	});

	describe("criterion 1: refused changes change nothing", () => {
		it("answers 400 with the schema's message to a malformed body", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const rowBefore = await sessionRow(session.id);

			const bodies: unknown[] = [
				{},
				{ enabled: true },
				{ perMinute: 5 },
				{ enabled: "true", perMinute: 5 },
				{ enabled: 1, perMinute: 5 },
				{ enabled: null, perMinute: 5 },
				{ enabled: true, perMinute: 0 },
				{ enabled: true, perMinute: 31 },
				{ enabled: true, perMinute: -1 },
				{ enabled: true, perMinute: 2.5 },
				{ enabled: true, perMinute: "5" },
				{ enabled: true, perMinute: null },
				{ enabled: true, perMinute: 5, open: true },
				{ enabled: true, perMinute: 5, slot: false },
			];
			for (const body of bodies) {
				expectJsonError(await setQa(two, session.id, ada, body), 400, schemaMessage(body));
			}

			expect(await sessionRow(session.id)).toEqual(rowBefore);
			const after = parsedSession(await read(one, session.id, ada));
			expect(after.qa).toEqual(DEFAULT_SETTINGS);
			expect(after.updatedAt).toBe(session.updatedAt);
		});

		it("answers 400 to JSON that is not an object or not JSON at all, and 415 to a body sent as text", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const url = `/api/sessions/${session.id}/qa`;
			const rowBefore = await sessionRow(session.id);

			// Sent as raw JSON: supertest sends a bare string as a form, which the guard refuses with 415.
			const sendRaw = (rawBody: string) => http(one).put(url).set("Cookie", ada.cookie).set("Content-Type", "application/json").send(rawBody);
			for (const rawBody of ["[]", '[{"enabled":true,"perMinute":5}]']) {
				expectJsonError(await sendRaw(rawBody), 400, NOT_A_JSON_OBJECT);
			}
			// The body parser refuses these before any route, with a message of its own.
			for (const rawBody of ["null", "true", "5", '"on"', '{"enabled":true,']) {
				expectJsonError(await sendRaw(rawBody), 400);
			}
			const asText = await http(one)
				.put(url)
				.set("Cookie", ada.cookie)
				.set("Content-Type", "text/plain")
				.send(JSON.stringify({ enabled: true, perMinute: 5 }));
			expectJsonError(asText, 415);

			expect(await sessionRow(session.id)).toEqual(rowBefore);
			expect(parsedSession(await read(two, session.id, ada)).qa).toEqual(DEFAULT_SETTINGS);
		});

		it("answers 401 'Not signed in.' signed out and to a participant's cookie alone", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			const url = `/api/sessions/${session.id}/qa`;
			const body = { enabled: true, perMinute: 5 };

			expectJsonError(await http(one).put(url).send(body), 401, NOT_SIGNED_IN);
			expectJsonError(await http(one).put(url).set("Cookie", sam.cookie).send(body), 401, NOT_SIGNED_IN);

			expect(parsedSession(await read(one, session.id, ada)).qa).toEqual(DEFAULT_SETTINGS);
			expect((await mine(two, sam.cookie)).qa).toEqual({ open: false, slot: false, perMinute: QA_PER_MINUTE_DEFAULT });
		});

		it("answers 409 'This session has ended.' for an ended session, switching on, off or setting the limit", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			await changed(one, session.id, ada, { enabled: true, perMinute: 8 });
			const ended = parsedSession(await end(one, session.id, ada));
			const rowBefore = await sessionRow(session.id);

			for (const body of [
				{ enabled: true, perMinute: 8 },
				{ enabled: false, perMinute: 8 },
				{ enabled: true, perMinute: 20 },
			]) {
				expectJsonError(await setQa(two, session.id, ada, body), 409, SESSION_ENDED);
			}

			expect(await sessionRow(session.id)).toEqual(rowBefore);
			const after = parsedSession(await read(one, session.id, ada));
			expect(after).toEqual(ended);
			expect(after.qa?.perMinute).toBe(8);
		});
	});

	describe("criterion 1: another instructor cannot change a session's Q&A", () => {
		it("gives B the missing-session 404 for A's live and ended sessions, identical to an unknown or malformed session, and A's rows are unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const live = await started(ada, { title: "Live" });
			const finished = await started(ada, { title: "Finished" });
			await changed(one, finished.session.id, ada, { enabled: true, perMinute: 6 });
			parsedSession(await end(one, finished.session.id, ada));
			const liveRows = await sessionRowsOf(live.collection.id);
			const finishedRows = await sessionRowsOf(finished.collection.id);
			const body = { enabled: true, perMinute: 30 };

			const unknown = await setQa(two, randomUUID(), bob, body);
			expectJsonError(unknown, 404, SESSION_NOT_FOUND);
			for (const sessionId of [live.session.id, finished.session.id, "abc", "not-a-uuid-at-all"]) {
				const res = await setQa(two, sessionId, bob, body);
				expectJsonError(res, 404, SESSION_NOT_FOUND);
				expect(snapshot(res), sessionId).toEqual(snapshot(unknown));
			}

			expect(await sessionRowsOf(live.collection.id)).toEqual(liveRows);
			expect(await sessionRowsOf(finished.collection.id)).toEqual(finishedRows);
			expect(parsedSession(await read(one, live.session.id, ada)).qa).toEqual(DEFAULT_SETTINGS);
		});

		it("pushes nothing to A's session for B's attempt", async () => {
			const ada = await signIn(one.app, oidc, "Ada");
			const bob = await signIn(one.app, oidc, "Bob");
			const { session } = await started(ada);
			const sam = await joined(session);
			const student = await watching(two, sam.cookie);
			const teacher = await watching(one, ada.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			expect((await teacher.watch(session.id)).ok).toBe(true);

			expect((await setQa(two, session.id, bob, { enabled: true, perMinute: 5 })).status).toBe(404);
			const pending = [student.nextState(), teacher.nextState()];
			const after = await changed(one, session.id, ada, { enabled: true, perMinute: 2 });
			for (const received of await Promise.all(pending)) {
				expectExactState(received, stateOf(after));
			}
			await quietPeriod();

			expect(student.states).toHaveLength(1);
			expect(teacher.states).toHaveLength(1);
		});
	});

	describe("criterion 1: everyone watching is told the Q&A state", () => {
		it("tells instructors and students on both replicas when Q&A is switched on, its limit changes and it is switched off", async () => {
			const ada = await signIn(one.app, oidc, "Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			const studentOne = await watching(one, sam.cookie);
			const studentTwo = await watching(two, sam.cookie);
			const instructorOne = await watching(one, ada.cookie);
			const instructorTwo = await watching(two, ada.cookie);
			expect((await studentOne.studentWatch()).ok).toBe(true);
			expect((await studentTwo.studentWatch()).ok).toBe(true);
			expect((await instructorOne.watch(session.id)).ok).toBe(true);
			expect((await instructorTwo.watch(session.id)).ok).toBe(true);
			const everyone = [studentOne, studentTwo, instructorOne, instructorTwo];

			const steps: [Replica, SessionQaSettings, SessionQaState][] = [
				[two, { enabled: true, perMinute: 5 }, { open: true, slot: false, perMinute: 5 }],
				[one, { enabled: true, perMinute: 25 }, { open: true, slot: false, perMinute: 25 }],
				[two, { enabled: false, perMinute: 25 }, { open: false, slot: false, perMinute: 25 }],
			];
			for (const [target, settings, qaState] of steps) {
				const pending = everyone.map((socket) => socket.nextState());
				const after = await changed(target, session.id, ada, settings);
				for (const received of await Promise.all(pending)) {
					expectExactState(received, { ...stateOf(after), qa: qaState });
				}
			}
		});

		it("carries the Q&A state in the acks of session:watch and student:watch", async () => {
			const ada = await signIn(one.app, oidc, "Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			const before = await watching(one, ada.cookie);
			const beforeAck = watchSessionAckSchema.parse(await before.watch(session.id));
			expect(beforeAck).toEqual({ ok: true, state: stateOf(session) });

			const after = await changed(two, session.id, ada, { enabled: true, perMinute: 11 });
			const teacher = await watching(two, ada.cookie);
			const student = await watching(one, sam.cookie);
			const teacherAck = watchSessionAckSchema.parse(await teacher.watch(session.id));
			const studentAck = watchSessionAckSchema.parse(await student.studentWatch());

			for (const ack of [teacherAck, studentAck]) {
				expect(ack.ok).toBe(true);
				expectExactState((ack as { state: SessionState }).state, stateOf(after));
				expect((ack as { state: StateWithQa }).state.qa).toEqual({ open: true, slot: false, perMinute: 11 });
			}
		});

		it("carries the Q&A state in the pushes of the session's other changes", async () => {
			const ada = await signIn(one.app, oidc, "Ada");
			const { questions, session } = await started(ada);
			const sam = await joined(session);
			const student = await watching(two, sam.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			let pending = student.nextState();
			await changed(one, session.id, ada, { enabled: true, perMinute: 4 });
			await pending;

			const moves: (() => Promise<Response>)[] = [
				() => setCurrent(one, session.id, ada, questions[0].id),
				() => closeQuestion(two, session.id, ada, questions[0].id),
				() => setCurrent(one, session.id, ada, null),
			];
			for (const move of moves) {
				pending = student.nextState();
				const after = parsedSession(await move());
				const received = await pending;
				expectExactState(received, stateOf(after));
				expect((received as StateWithQa).qa).toEqual({ open: true, slot: false, perMinute: 4 });
			}
		});

		it("closes Q&A for everyone when the session ends, keeping the limit, and GET /me says so", async () => {
			const ada = await signIn(one.app, oidc, "Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			await changed(one, session.id, ada, { enabled: true, perMinute: 6 });
			expect((await mine(two, sam.cookie)).qa).toEqual({ open: true, slot: false, perMinute: 6 });
			const student = await watching(two, sam.cookie);
			const teacher = await watching(one, ada.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			expect((await teacher.watch(session.id)).ok).toBe(true);

			const pending = [student.nextState(), teacher.nextState()];
			const ended = parsedSession(await end(two, session.id, ada));

			for (const received of await Promise.all(pending)) {
				expectExactState(received, { ...stateOf(ended), qa: { open: false, slot: false, perMinute: 6 } });
			}
			expect(await mine(one, sam.cookie)).toMatchObject({ status: "ended", qa: { open: false, slot: false, perMinute: 6 } });
		});

		it("pushes nothing for a refused change: a malformed body, a signed-out request or an ended session", async () => {
			const ada = await signIn(one.app, oidc, "Ada");
			const { session } = await started(ada);
			const sam = await joined(session);
			const student = await watching(two, sam.cookie);
			const teacher = await watching(one, ada.cookie);
			expect((await student.studentWatch()).ok).toBe(true);
			expect((await teacher.watch(session.id)).ok).toBe(true);

			let pending = [student.nextState(), teacher.nextState()];
			const switchedOn = await changed(one, session.id, ada, { enabled: true, perMinute: 5 });
			await Promise.all(pending);
			expect((await setQa(two, session.id, ada, { enabled: true, perMinute: 0 })).status).toBe(400);
			expect((await http(one).put(`/api/sessions/${session.id}/qa`).send({ enabled: false, perMinute: 5 })).status).toBe(401);
			await quietPeriod();
			expect(student.states).toHaveLength(1);
			expect(teacher.states).toHaveLength(1);
			expectExactState(student.states[0], stateOf(switchedOn));

			pending = [student.nextState(), teacher.nextState()];
			parsedSession(await end(one, session.id, ada));
			await Promise.all(pending);
			expect((await setQa(two, session.id, ada, { enabled: true, perMinute: 5 })).status).toBe(409);
			await quietPeriod();
			expect(student.states).toHaveLength(2);
			expect(teacher.states).toHaveLength(2);
		});
	});

	describe("criterion 1: storage, sessions.qa_enabled and sessions.qa_per_minute", () => {
		/** Runs `statement` and returns the Postgres error code it fails with, or undefined if it succeeds. */
		async function failureCode(statement: () => PromiseLike<unknown>): Promise<string | undefined> {
			try {
				await statement();
				return undefined;
			} catch (error) {
				return (driverError(error) as { code?: string }).code;
			}
		}

		/** Writes the Q&A columns of a session row, cast past the types until the schema has them. */
		const writeQa = (sessionId: string, values: { qaEnabled?: boolean | null; qaPerMinute?: number | null }) => {
			const columns: Record<string, unknown> = { ...values, updatedAt: touchUpdatedAt(sessions) };
			return postgres.db
				.update(sessions)
				.set(columns as Partial<NewSession>)
				.where(eq(sessions.id, sessionId));
		};

		it("gives a row inserted without them Q&A off and 5 a minute", async () => {
			const ada = await instructor("Ada");
			const { collection } = await started(ada);

			const [inserted] = await postgres.db
				.insert(sessions)
				.values({ ownerId: ada.id, collectionId: collection.id, joinCode: randomJoinCode(), status: "ended", endedAt: new Date() })
				.returning({ id: sessions.id });

			expect(await sessionRow(inserted.id)).toMatchObject({ qaEnabled: false, qaPerMinute: QA_PER_MINUTE_DEFAULT });
		});

		it("refuses a limit of 0 or 31, and takes 1 and 30", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			expect(await failureCode(() => writeQa(session.id, { qaPerMinute: 0 }))).toBe(CHECK_VIOLATION);
			expect(await failureCode(() => writeQa(session.id, { qaPerMinute: 31 }))).toBe(CHECK_VIOLATION);
			expect(await sessionRow(session.id)).toMatchObject({ qaPerMinute: QA_PER_MINUTE_DEFAULT });

			expect(await failureCode(() => writeQa(session.id, { qaPerMinute: 1 }))).toBeUndefined();
			expect(await sessionRow(session.id)).toMatchObject({ qaPerMinute: 1 });
			expect(await failureCode(() => writeQa(session.id, { qaPerMinute: 30 }))).toBeUndefined();
			expect(await sessionRow(session.id)).toMatchObject({ qaPerMinute: 30 });
		});

		it("refuses a row inserted with a limit outside 1 to 30", async () => {
			const ada = await instructor("Ada");
			const { collection } = await started(ada);

			for (const qaPerMinute of [0, 31]) {
				const code = await failureCode(() =>
					postgres.db.insert(sessions).values({
						ownerId: ada.id,
						collectionId: collection.id,
						joinCode: randomJoinCode(),
						status: "ended",
						endedAt: new Date(),
						qaPerMinute,
					} as NewSession),
				);
				expect(code, String(qaPerMinute)).toBe(CHECK_VIOLATION);
			}
		});

		it("refuses null in either column", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			expect(await failureCode(() => writeQa(session.id, { qaEnabled: null }))).toBe(NOT_NULL_VIOLATION);
			expect(await failureCode(() => writeQa(session.id, { qaPerMinute: null }))).toBe(NOT_NULL_VIOLATION);
		});
	});
});
