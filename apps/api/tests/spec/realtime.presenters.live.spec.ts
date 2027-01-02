import { randomBytes, randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	collectionResponseSchema,
	PRESENTER_SOCKET_ERRORS,
	presenterScreenResponseSchema,
	presenterWatchAckSchema,
	type Session,
	sessionResponseSchema,
} from "@engageed/shared";
import type { Realtime as SourceRealtime } from "../../src/realtime";
import { installedRegistry } from "../../src/registry";
import { createPresentersRouter } from "../../src/routes/presenters";
import { createPresenterScreenService } from "../../src/services/presenter-screen";
import { createPresenterStore } from "../../src/services/presenters";
import { createPostgres, type Postgres } from "../../src/services/postgres";
import { createRequestRedisConnection } from "../../src/services/redis";
import { createFakeOidc } from "../support/auth";
import { signIn, type SignedInInstructor } from "../support/collections";
import { http, loadLiveSessionSeams, quietPeriod, type Replica, seamProblems, startReplica, watcher, type Watcher } from "../support/live-sessions";
import { loadParticipantSeams, PARTICIPANT_COOKIE_NAME, participantToken } from "../support/participants";
import { pairProjector, PRESENTER_COOKIE_NAME } from "../support/presenters";
import { createQuestion, mcqInput } from "../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../support/services";

// Acceptance tests for F19 "presenter view", slice presenter-realtime
// (criteria 2, 3, 7 and 9 as the API's sockets serve them), written from
// ADR-017 ("Live updates", "Disconnecting") and packages/shared before any
// implementation. Two replicas share Valkey through the Redis adapter, each
// serving the presenter routes, with createRealtime given the screen service
// as `screens` (see tests/support/live-sessions.ts). The worker's pushes to
// the presenter room are in apps/worker/tests/spec/results.live.spec.ts.
// Skipped when Postgres or Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("presenter sockets (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const NOT_PAIRED = PRESENTER_SOCKET_ERRORS.notPaired;

/** What a socket received, in order: every server event, then its disconnect and the reason. */
type Recorded = { event: string; payload?: unknown };

describe.skipIf(!reachable)("presenter sockets against live Postgres and two replicas on Valkey", () => {
	const keyPrefix = `engageed:presenter-realtime:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let left: Replica;
	let right: Replica;
	let ada: SignedInInstructor;

	beforeAll(async () => {
		const seams = await loadLiveSessionSeams();
		const participants = await loadParticipantSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		const redis = createRequestRedisConnection(redisUrl, "acceptance-presenter-realtime");
		connections.push(redis);
		const presenter = {
			presenters: createPresenterStore(postgres.db, { redis, keyPrefix }),
			screens: createPresenterScreenService(postgres.db, {
				registry: installedRegistry(),
				resultsQueue: { notify: async () => undefined, version: async () => 0 },
				log: () => undefined,
			}),
			createPresentersRouter,
		};
		for (let index = 0; index < 2; index++) {
			replicas.push(await startReplica({ postgres, redisUrl, keyPrefix, oidc, seams, connections, realtimeRedis: true, participants, presenter }));
		}
		[left, right] = replicas;
		ada = await signIn(left.app, oidc, "Ada");
	});

	afterEach(() => {
		for (const opened of watchers.splice(0)) {
			opened.close();
		}
	});

	afterAll(async () => {
		await Promise.all(replicas.map((replica) => replica.close()));
		const keys = connections[0] ? await connections[0].keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await connections[0].del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit()));
		await postgres?.close();
		await database?.drop();
	});

	/** A live session of a new collection of Ada's with two MCQs, none on screen. */
	async function liveSession() {
		const created = await http(left).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Week 12" }).expect(201);
		const collectionId = collectionResponseSchema.parse(created.body).collection.id;
		const questions = [await createQuestion(left.app, ada, collectionId, mcqInput("First?")), await createQuestion(left.app, ada, collectionId, mcqInput("Second?"))];
		const started = await http(left).post(`/api/collections/${collectionId}/sessions`).set("Cookie", ada.cookie).send({});
		expect(started.status, started.text).toBe(201);
		return { session: sessionResponseSchema.parse(started.body).session, questions };
	}

	/** Puts a question on screen through `replica`; the session it answers with. */
	async function show(replica: Replica, sessionId: string, questionId: string | null): Promise<Session> {
		const res = await http(replica).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", ada.cookie).send({ questionId });
		expect(res.status, res.text).toBe(200);
		return sessionResponseSchema.parse(res.body).session;
	}

	/** A connected socket recording every event it receives and its disconnect; throws if it cannot connect. */
	async function recording(replica: Replica, cookie: string) {
		const opened = await watcher(replica.url, { cookie });
		watchers.push(opened);
		const received: Recorded[] = [];
		opened.socket.onAny((event: string, payload: unknown) => received.push({ event, payload }));
		opened.socket.on("disconnect", (reason) => received.push({ event: "disconnect", payload: reason }));
		return { ...opened, received };
	}

	/** A presenter socket whose `presenter:watch` was acked with a screen. */
	async function presenting(replica: Replica, cookie: string) {
		const socket = await recording(replica, cookie);
		const ack = presenterWatchAckSchema.parse(await socket.presenterWatch());
		expect(ack.ok, JSON.stringify(ack)).toBe(true);
		return socket;
	}

	/** How a socket with `cookie` fares: "refused" at the handshake, "watching", or the ack's error; and the socket, when it connected. */
	async function presenterWatchOutcome(replica: Replica, cookie: string | undefined) {
		let socket: Awaited<ReturnType<typeof recording>>;
		try {
			socket = await recording(replica, cookie ?? "");
		} catch {
			return { outcome: "refused" };
		}
		const ack = presenterWatchAckSchema.parse(await socket.presenterWatch());
		return { outcome: ack.ok ? "watching" : ack.error, socket };
	}

	/** Resolves once `received` holds an event named `event`, or rejects after `ms`. */
	async function eventually(received: Recorded[], event: string, ms = 4000) {
		const deadline = Date.now() + ms;
		while (!received.some((entry) => entry.event === event)) {
			if (Date.now() > deadline) {
				throw new Error(`no ${event} within ${ms}ms; got ${JSON.stringify(received.map((entry) => entry.event))}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	const names = (received: Recorded[]) => received.map((entry) => entry.event);

	it("loads the seams", () => {
		expect(seamProblems()).toEqual([]);
	});

	describe("presenter:watch", () => {
		it("acks the screen GET /api/presenters/me/screen answers, and joins the presenter room only", async () => {
			const { session, questions } = await liveSession();
			const cookie = await pairProjector(left.url, ada.cookie, session.id);
			const projector = await recording(right, cookie);

			const ack = presenterWatchAckSchema.parse(await projector.presenterWatch());
			const screen = await http(left).get("/api/presenters/me/screen").set("Cookie", cookie);
			expect(screen.status, screen.text).toBe(200);
			expect(ack).toEqual({ ok: true, screen: presenterScreenResponseSchema.parse(screen.body).screen });

			const opened = await show(left, session.id, questions[0].id);
			await eventually(projector.received, "session:state");
			(left.realtime as unknown as SourceRealtime).toInstructors(session.id, "session:results", {
				sessionId: session.id,
				questionId: questions[0].id,
				version: 1,
				type: questions[0].type,
				responseCount: 1,
			});
			await quietPeriod();
			expect(projector.received).toEqual([
				{
					event: "session:state",
					payload: {
						sessionId: session.id,
						status: "live",
						currentQuestionId: questions[0].id,
						questionPhase: "open",
						answerRevealed: false,
						resultsShown: false,
						updatedAt: opened.updatedAt,
						qa: { open: false, slot: false, perMinute: 5 },
					},
				},
			]);
		});

		it("acks notPaired, joining nothing, for a missing, forged or revoked presenter cookie, a participant cookie and an instructor", async () => {
			const { session, questions } = await liveSession();
			const accepted = await presenting(left, await pairProjector(left.url, ada.cookie, session.id));

			const [, payload, signature] = (await pairProjector(left.url, ada.cookie, session.id)).split(".");
			const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { r: string; s: string; e: number };
			const forgedPayload = Buffer.from(JSON.stringify({ ...claims, r: randomUUID() })).toString("base64url");
			const forged = `${PRESENTER_COOKIE_NAME}=pr1.${forgedPayload}.${signature}`;
			const other = await liveSession();
			const revoked = await pairProjector(left.url, ada.cookie, other.session.id);
			expect((await http(left).delete(`/api/sessions/${other.session.id}/presenters`).set("Cookie", ada.cookie).send({})).status).toBe(204);
			const joined = await http(left).post("/api/participants").send({ joinCode: session.joinCode, displayName: "Sam" });
			expect(joined.status, joined.text).toBe(201);
			const student = `${PARTICIPANT_COOKIE_NAME}=${participantToken(joined)}`;

			const outcomes = {
				missing: await presenterWatchOutcome(right, undefined),
				forged: await presenterWatchOutcome(right, forged),
				revoked: await presenterWatchOutcome(right, revoked),
				participant: await presenterWatchOutcome(right, student),
				instructor: await presenterWatchOutcome(right, ada.cookie),
			};
			for (const key of ["missing", "forged", "revoked"] as const) {
				expect(["refused", NOT_PAIRED], key).toContain(outcomes[key].outcome);
			}
			expect(outcomes.participant.outcome).toBe(NOT_PAIRED);
			expect(outcomes.instructor.outcome).toBe(NOT_PAIRED);

			await show(left, session.id, questions[0].id);
			await eventually(accepted.received, "session:state");
			await quietPeriod();
			for (const [key, { socket }] of Object.entries(outcomes)) {
				expect(socket?.received ?? [], key).toEqual([]);
			}
		});

		it("refuses session:watch and student:watch from a presenter socket, which then joins neither room", async () => {
			const { session, questions } = await liveSession();
			const projector = await recording(right, await pairProjector(left.url, ada.cookie, session.id));
			const instructor = await recording(left, ada.cookie);
			expect(await instructor.watch(session.id)).toMatchObject({ ok: true });

			expect(await projector.watch(session.id)).toMatchObject({ ok: false });
			expect(await projector.studentWatch()).toMatchObject({ ok: false });

			await show(left, session.id, questions[0].id);
			(left.realtime as unknown as SourceRealtime).toInstructors(session.id, "session:results", {
				sessionId: session.id,
				questionId: questions[0].id,
				version: 1,
				type: questions[0].type,
				responseCount: 0,
			});
			await eventually(instructor.received, "session:results");
			await quietPeriod();
			expect(names(instructor.received)).toEqual(["session:state", "session:results"]);
			expect(projector.received).toEqual([]);
		});
	});

	it("sends every session:state to the presenter room on both replicas", async () => {
		const { session, questions } = await liveSession();
		const cookie = await pairProjector(right.url, ada.cookie, session.id);
		const projectors = [await presenting(left, cookie), await presenting(right, await pairProjector(left.url, ada.cookie, session.id))];

		const opened = await show(left, session.id, questions[0].id);
		const shown = await http(right).put(`/api/sessions/${session.id}/results-shown`).set("Cookie", ada.cookie).send({ questionId: questions[0].id, shown: true });
		expect(shown.status, shown.text).toBe(200);
		const shownAt = sessionResponseSchema.parse(shown.body).session.updatedAt;
		await quietPeriod(600);

		for (const projector of projectors) {
			expect(projector.received.map(({ payload }) => payload)).toMatchObject([
				{ sessionId: session.id, currentQuestionId: questions[0].id, resultsShown: false, updatedAt: opened.updatedAt },
				{ sessionId: session.id, currentQuestionId: questions[0].id, resultsShown: true, updatedAt: shownAt },
			]);
			expect(names(projector.received)).toEqual(["session:state", "session:state"]);
		}
	});

	describe("disconnecting projectors", () => {
		it("tells every socket of the revoked rows on both replicas, then drops them; others stay, and the old cookie cannot watch again", async () => {
			const { session, questions } = await liveSession();
			const other = await liveSession();
			const [first, second] = [await pairProjector(left.url, ada.cookie, session.id), await pairProjector(left.url, ada.cookie, session.id)];
			const revoked = [await presenting(left, first), await presenting(right, first), await presenting(right, second)];
			const elsewhere = await presenting(left, await pairProjector(left.url, ada.cookie, other.session.id));

			const res = await http(right).delete(`/api/sessions/${session.id}/presenters`).set("Cookie", ada.cookie).send({});
			expect(res.status, res.text).toBe(204);

			for (const [index, projector] of revoked.entries()) {
				await eventually(projector.received, "disconnect");
				expect(projector.received, `socket ${index}`).toEqual([
					{ event: "presenter:disconnected", payload: undefined },
					{ event: "disconnect", payload: "io server disconnect" },
				]);
			}

			const afterwards = await presenting(right, await pairProjector(left.url, ada.cookie, session.id));
			await show(left, other.session.id, other.questions[0].id);
			await show(left, session.id, questions[0].id);
			await eventually(afterwards.received, "session:state");
			await eventually(elsewhere.received, "session:state");
			await quietPeriod();
			for (const projector of [elsewhere, afterwards]) {
				expect(projector.socket.connected).toBe(true);
				expect(names(projector.received)).toEqual(["session:state"]);
			}

			expect(["refused", NOT_PAIRED]).toContain((await presenterWatchOutcome(left, first)).outcome);
		});
	});
});
