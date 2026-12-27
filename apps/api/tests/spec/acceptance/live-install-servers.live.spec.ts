import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plugins, questions, responses, sessions, users } from "@engageed/db";
import {
	PLUGINS_CHANGED_CHANNEL,
	QUESTION_NEEDS_NEWER_PLUGIN,
	QUESTION_TYPE_UNAVAILABLE,
	UNKNOWN_QUESTION_TYPE,
} from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import {
	closeAndReveal,
	createdOnceKnown,
	createQuestion,
	currentQuestion,
	expectJsonError,
	join,
	listQuestions,
	newCollection,
	openQuestion,
	previewAnswer,
	questionsPath,
	readQuestion,
	readResults,
	sendAnswer,
	startSession,
} from "../../support/classroom";
import type { SignedInInstructor } from "../../support/collections";
import { archiveOf, manifestOf, newPublisher, trustedKeysText } from "../../support/plugin-archives";
import { writePluginRows } from "../../support/plugin-rows";
import {
	type ApiProcess,
	pluginStore,
	PROMPTLY,
	signInDirectly,
	startApi,
	START_TIMEOUT_MS,
	stuckPostgres,
	subscribers,
	untilListening,
	valkeyDatabase,
	watchCommands,
	WITHIN_A_CHECK,
} from "../../support/processes";
import { valkeyDatabaseOf } from "../../support/valkey-databases";
import { mcqInput } from "../../support/questions";
import { rating, ratingArchive, ratingCounts, ratingInput, RATING_TYPE } from "../../support/rating";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// F15, slice servers: running API replicas use the plugins installed while
// they run (ADR-016), criteria S3 to S6, against live Postgres and Valkey.
// Each replica is a process started from src/index.ts. S1 needs the worker
// too, so it is among the worker's specs, and S2 is in
// tests/spec/app.plugin-snapshot.spec.ts.
//
// Creates and drops throwaway databases, and keeps to a logical database of
// Valkey of its own; skipped when either service does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const VALKEY_DATABASE = valkeyDatabaseOf(import.meta.filename);
const redisUrl = valkeyDatabase(resolveTestRedisUrl(), VALKEY_DATABASE);
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const TICK = "org.example.tick";
const TOCK = "org.example.tock";
const TACK = "org.example.tack";
const TECK = "org.example.teck";
const publisher = newPublisher("example-2026", "org.example");
/** Not trusted. */
const stranger = newPublisher("stranger-2026", "org.example");

describe.runIf(servicesRequired && !reachable)("running replicas and installed plugins (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("running replicas and installed plugins", { timeout: 120_000 }, () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	const started: ApiProcess[] = [];

	async function start(changes: Record<string, string> = {}): Promise<ApiProcess> {
		const api = await startApi({
			DATABASE_URL: database.url,
			REDIS_URL: redisUrl,
			PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]),
			RESPONSE_MAX_PER_PARTICIPANT: "1000",
			...changes,
		});
		started.push(api);
		return api;
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = new Redis(redisUrl);
	});

	afterAll(async () => {
		await Promise.all(started.map((api) => api.kill()));
		// Only this spec uses this logical database, so what is in it is what its queues left.
		await redis?.flushdb();
		redis?.disconnect();
		await postgres?.close();
		await database?.drop();
	});

	describe("with two replicas", () => {
		const CHECKER_URL = "http://checker-tick.example:8080";
		let ratingBytes: Uint8Array;
		let first: ApiProcess;
		let second: ApiProcess;
		let ada: SignedInInstructor;
		let bob: SignedInInstructor;

		beforeAll(async () => {
			ratingBytes = await ratingArchive(publisher);
			[first, second] = await Promise.all([start({ CHECKER_TICK_URL: CHECKER_URL }), start({ CHECKER_TICK_URL: CHECKER_URL })]);
			await Promise.all([untilListening(first), untilListening(second)]);
		}, 2 * START_TIMEOUT_MS);

		beforeEach(async () => {
			await postgres.db.delete(users);
			await postgres.db.delete(plugins);
			await redis.publish(PLUGINS_CHANGED_CHANNEL, "{}");
			ada = await signInDirectly(postgres, redis, "Ada");
			bob = await signInDirectly(postgres, redis, "Bob");
			await onBoth((url) => createQuestion(url, ada, randomUUID(), ratingInput()), "400 " + UNKNOWN_QUESTION_TYPE);
		});

		/** Waits until both replicas answer a request so. */
		async function onBoth(ask: (url: string) => PromiseLike<Response>, answer: string, patience = PROMPTLY): Promise<void> {
			for (const { url } of [first, second]) {
				await expect
					.poll(
						async () => {
							const res = await ask(url);
							return `${res.status} ${res.body.error ?? ""}`.trim();
						},
						{ ...patience, message: url },
					)
					.toBe(answer);
			}
		}

		/** Installs the sample plugin, creates a question of it once both replicas have it, and starts a session with a student in it. */
		async function ratingLesson() {
			const store = pluginStore(postgres, publisher, redis);
			await store.install(ratingBytes);
			const collectionId = await newCollection(first.url, ada);
			const question = await createdOnceKnown(first.url, ada, collectionId, ratingInput(), PROMPTLY);
			await onBoth((url) => readQuestion(url, ada, collectionId, question.id), "200");
			await onBoth((url) => createQuestion(url, ada, randomUUID(), ratingInput()), "404 Collection not found.");
			const session = await startSession(first.url, ada, collectionId);
			const sam = await join(first.url, session, "Sam");
			return { store, collectionId, question, session, sam };
		}

		const rowsOf = async (collectionId: string) => ({
			questions: await postgres.db.select().from(questions).where(eq(questions.collectionId, collectionId)).orderBy(questions.id),
			sessions: await postgres.db.select().from(sessions).where(eq(sessions.collectionId, collectionId)),
			responses: await postgres.db.select().from(responses).where(eq(responses.collectionId, collectionId)),
		});

		it("S4: a disabled type's questions are listed as stored and otherwise unavailable, and enabling gives everything back", async () => {
			const { store, collectionId, question, session, sam } = await ratingLesson();
			const other = await createQuestion(second.url, ada, collectionId, mcqInput());
			expect(other.status, other.text).toBe(201);
			expect((await openQuestion(first.url, ada, session.id, question.id)).status).toBe(200);
			expect((await sendAnswer(second.url, sam, question.id, rating(3))).status).toBe(200);
			expect((await openQuestion(first.url, ada, session.id, null)).status).toBe(200);
			const before = await rowsOf(collectionId);

			await store.disable(RATING_TYPE);
			await onBoth((url) => readResults(url, ada, session.id, question.id), `409 ${QUESTION_TYPE_UNAVAILABLE}`);

			for (const { url } of [first, second]) {
				const listed = await listQuestions(url, ada, collectionId);
				expect(listed.status, listed.text).toBe(200);
				expect(listed.body.questions).toMatchObject([
					{ id: question.id, type: RATING_TYPE, content: ratingInput().content },
					{ id: other.body.question.id },
				]);
				expectJsonError(await openQuestion(url, ada, session.id, question.id), 409, QUESTION_TYPE_UNAVAILABLE);
				expectJsonError(
					await request(url).put(questionsPath(collectionId, question.id)).set("Cookie", ada.cookie).send(ratingInput("Changed?")),
					400,
					UNKNOWN_QUESTION_TYPE,
				);
				const stillWorks = await openQuestion(url, ada, session.id, other.body.question.id);
				expect(stillWorks.status, stillWorks.text).toBe(200);
				expect((await openQuestion(url, ada, session.id, null)).status).toBe(200);
			}
			const during = await rowsOf(collectionId);
			expect(during.questions).toEqual(before.questions);
			expect(during.responses).toEqual(before.responses);

			await store.enable(RATING_TYPE);
			await onBoth((url) => readResults(url, ada, session.id, question.id), "200");

			for (const { url } of [first, second]) {
				const results = await readResults(url, ada, session.id, question.id);
				expect(results.body.results).toMatchObject({ responseCount: 1, values: ratingCounts(0, 0, 0, 1, 0), mean: 3 });
				const reopened = await openQuestion(url, ada, session.id, question.id);
				expect(reopened.status, reopened.text).toBe(200);
				expect((await currentQuestion(url, sam)).body).toMatchObject({ phase: "open", answer: rating(3) });
			}
		});

		it("S4: a disabled type's question that is on screen all the same is unavailable to its students, and comes back", async () => {
			const { store, collectionId, question, session, sam } = await ratingLesson();
			await store.disable(RATING_TYPE);
			await onBoth((url) => readResults(url, ada, session.id, question.id), `409 ${QUESTION_TYPE_UNAVAILABLE}`);
			await store.enable(RATING_TYPE);
			await onBoth((url) => readResults(url, ada, session.id, question.id), "200");
			expect((await openQuestion(first.url, ada, session.id, question.id)).status).toBe(200);
			expect((await sendAnswer(first.url, sam, question.id, rating(2))).status).toBe(200);
			const before = await rowsOf(collectionId);
			// The command refuses while the question is on screen, but one opened in the same instant gets past it.
			await postgres.db.update(plugins).set({ enabled: false }).where(eq(plugins.id, RATING_TYPE));
			await redis.publish(PLUGINS_CHANGED_CHANNEL, "{}");
			await onBoth((url) => currentQuestion(url, sam), `409 ${QUESTION_TYPE_UNAVAILABLE}`);

			for (const { url } of [first, second]) {
				expectJsonError(await sendAnswer(url, sam, question.id, rating(1)), 409, QUESTION_TYPE_UNAVAILABLE);
				expectJsonError(await previewAnswer(url, sam, question.id), 409, QUESTION_TYPE_UNAVAILABLE);
				expectJsonError(await readResults(url, ada, session.id, question.id), 409, QUESTION_TYPE_UNAVAILABLE);
			}
			expect(await rowsOf(collectionId)).toEqual(before);

			await store.enable(RATING_TYPE);
			await onBoth((url) => currentQuestion(url, sam), "200");
			await closeAndReveal(second.url, ada, session.id, question.id);
			expect((await currentQuestion(first.url, sam)).body).toMatchObject({
				phase: "closed",
				answer: rating(2),
				feedback: { verdict: "ungraded" },
			});
		});

		it("S6: instructor B gets the 404 of what does not exist for A's question of an installed type, and changes nothing", async () => {
			const { collectionId, question, session } = await ratingLesson();
			expect((await openQuestion(first.url, ada, session.id, question.id)).status).toBe(200);
			const before = await rowsOf(collectionId);
			const nowhere = randomUUID();
			const as = (who: SignedInInstructor, method: "get" | "post" | "put" | "delete", path: string, body?: object) =>
				request(second.url)[method](path).set("Cookie", who.cookie).set("Content-Type", "application/json").send(body);
			const attempts: ((collection: string, session: string) => PromiseLike<Response>)[] = [
				(collection) => as(bob, "get", questionsPath(collection)),
				(collection) => as(bob, "get", questionsPath(collection, question.id)),
				(collection) => as(bob, "post", questionsPath(collection), ratingInput("Bob's")),
				(collection) => as(bob, "put", questionsPath(collection, question.id), ratingInput("Bob's")),
				(collection) => as(bob, "put", questionsPath(collection, "order"), { questionIds: [question.id] }),
				(collection) => as(bob, "delete", questionsPath(collection, question.id)),
				(collection) => as(bob, "post", `/api/collections/${collection}/sessions`, {}),
				(_collection, live) => as(bob, "get", `/api/sessions/${live}/questions/${question.id}/results`),
				(_collection, live) => as(bob, "put", `/api/sessions/${live}/current-question`, { questionId: null }),
				(_collection, live) => as(bob, "post", `/api/sessions/${live}/close-question`, { questionId: question.id }),
				(_collection, live) => as(bob, "put", `/api/sessions/${live}/answer-revealed`, { questionId: question.id, revealed: true }),
			];

			for (const [index, attempt] of attempts.entries()) {
				const adas = await attempt(collectionId, session.id);
				const missing = await attempt(nowhere, nowhere);
				expect(adas.status, `attempt ${index}: ${adas.text}`).toBe(404);
				expect(missing.status, `attempt ${index}`).toBe(404);
				expect(adas.body, `attempt ${index}`).toEqual(missing.body);
			}

			// B's own collection does not reach A's question either.
			const bobs = await newCollection(second.url, bob);
			expectJsonError(await readQuestion(second.url, bob, bobs, question.id), 404);
			expect(await rowsOf(collectionId)).toEqual(before);
			expect((await request(second.url).get(questionsPath(collectionId, question.id))).status).toBe(401);
		});

		it("marks a question stored by a newer version than the one installed since, and refuses to open it until that is back", async () => {
			const store = pluginStore(postgres, publisher, redis);
			await store.install((await archiveOf({ manifest: manifestOf(TICK, "2.0.0"), contentVersion: 2 }, publisher)).bytes);
			const collectionId = await newCollection(first.url, ada);
			const body = { type: TICK, prompt: "Tick?", content: { secret: "hunter2" } };
			const question = await createdOnceKnown(first.url, ada, collectionId, body, PROMPTLY);

			await store.disable(TICK);
			await store.remove(TICK);
			await store.install((await archiveOf({ manifest: manifestOf(TICK, "1.0.0") }, publisher)).bytes);

			const session = await startSession(first.url, ada, collectionId);
			for (const { url } of [first, second]) {
				await expect
					.poll(async () => (await readQuestion(url, ada, collectionId, question.id)).body.question, { ...PROMPTLY, message: url })
					.toMatchObject({ id: question.id, content: body.content, needsNewerPlugin: true });
				expect((await listQuestions(url, ada, collectionId)).status).toBe(200);
				expectJsonError(await openQuestion(url, ada, session.id, question.id), 409, QUESTION_NEEDS_NEWER_PLUGIN);
			}

			await store.install((await archiveOf({ manifest: manifestOf(TICK, "2.1.0"), contentVersion: 2 }, publisher)).bytes);

			await onBoth((url) => openQuestion(url, ada, session.id, question.id), "200");
			for (const { url } of [first, second]) {
				expect((await readQuestion(url, ada, collectionId, question.id)).body.question).not.toHaveProperty("needsNewerPlugin");
			}
			for (const api of [first, second]) {
				expect(api.output()).not.toContain("hunter2");
			}
		});

		it("gives an installed plugin's checker the settings the replica was started with", async () => {
			const checking = await archiveOf(
				{
					manifest: manifestOf(TICK),
					envName: "TICK",
					createChecker: `return { check: async () => ({ correct: options.URL === ${JSON.stringify(CHECKER_URL)} }), equivalent: async () => true };`,
				},
				publisher,
			);
			await pluginStore(postgres, publisher, redis).install(checking.bytes);
			const collectionId = await newCollection(first.url, ada);
			// Its checker reads this answer before the question is stored, and is satisfied only with the setting.
			const body = { type: TICK, prompt: "Tick?", content: { references: [{ value: "x", name: "the answer" }] } };

			for (const { url } of [first, second]) {
				await createdOnceKnown(url, ada, collectionId, body, PROMPTLY);
			}
		});

		it("S3: finds a change nobody announced at the next periodic check", async () => {
			const collectionId = await newCollection(first.url, ada);

			expect(await pluginStore(postgres, publisher).install(ratingBytes)).toMatchObject({ announcement: "failed" });

			await Promise.all([first, second].map(({ url }) => createdOnceKnown(url, ada, collectionId, ratingInput(), WITHIN_A_CHECK)));
		});

		it("follows announcements again after its connections to Valkey were cut", async () => {
			const before = await subscribers(redis, VALKEY_DATABASE);
			// Socket.IO's and the watch's, on each replica.
			expect(before).toHaveLength(4);
			for (const id of before) {
				await redis.client("KILL", "ID", id);
			}
			await expect
				.poll(async () => (await subscribers(redis, VALKEY_DATABASE)).filter((id) => !before.includes(id)).length, PROMPTLY)
				.toBe(4);

			await pluginStore(postgres, publisher, redis).install(ratingBytes);

			const collectionId = await newCollection(first.url, ada);
			for (const { url } of [first, second]) {
				await createdOnceKnown(url, ada, collectionId, ratingInput(), PROMPTLY);
			}
		});

		it("stops watching, then closes its connection, and ends when it is told to stop", async () => {
			const watched = await watchCommands(redisUrl);
			try {
				expect(await second.terminate()).toEqual({ status: 0, signal: null });

				const unsubscribed = () =>
					watched.commands.filter(
						({ database: index, words }) =>
							index === String(VALKEY_DATABASE) && words[0].toLowerCase() === "unsubscribe" && words.includes(PLUGINS_CHANGED_CHANNEL),
					);
				await expect.poll(() => unsubscribed().length, PROMPTLY).toBe(1);
				// Only the replica still running has any.
				await expect.poll(async () => (await subscribers(redis, VALKEY_DATABASE)).length, PROMPTLY).toBe(2);
			} finally {
				watched.stop();
			}
		});
	});

	describe("S5: starting", () => {
		it("leaves out installed plugins that do not load, and serves the others and the bundled ones", async () => {
			const own = await createMigratedTestDatabase(resolved.url ?? "");
			const ownPostgres = createPostgres(own.url);
			let api: ApiProcess | undefined;
			try {
				const throwing = await archiveOf({ manifest: manifestOf(TOCK), server: 'throw new Error("hunter2");' }, publisher);
				await writePluginRows(ownPostgres.db, { id: TOCK, archive: throwing });
				await writePluginRows(ownPostgres.db, { id: TACK, archive: await archiveOf({ manifest: manifestOf(TACK) }, stranger) });
				const endless = await archiveOf(
					{ manifest: manifestOf(TECK), server: "setInterval(() => undefined, 1000); await new Promise(() => undefined);" },
					publisher,
				);
				await writePluginRows(ownPostgres.db, { id: TECK, archive: endless });
				await writePluginRows(ownPostgres.db, { id: TICK, archive: await archiveOf({ manifest: manifestOf(TICK) }, publisher) });

				api = await start({ DATABASE_URL: own.url });
				expect(await untilListening(api)).toBe(200);

				const ada = await signInDirectly(ownPostgres, redis, "Ada");
				const collectionId = await newCollection(api.url, ada);
				// At once, not after a wait: a replica has its plugins before it listens.
				for (const body of [{ type: TICK, prompt: "Tick?", content: {} }, mcqInput()]) {
					const created = await createQuestion(api.url, ada, collectionId, body);
					expect(created.status, created.text).toBe(201);
				}
				for (const id of [TOCK, TACK, TECK]) {
					expectJsonError(await createQuestion(api.url, ada, collectionId, { type: id, prompt: "?", content: {} }), 400, UNKNOWN_QUESTION_TYPE);
					expect(api.output()).toContain(id);
				}
				expect(api.output()).not.toContain("hunter2");
				expect(api.output()).not.toContain(publisher.trustedKey.publicKey);
			} finally {
				await api?.kill();
				await ownPostgres.close();
				await own.drop();
			}
		});

		it("starts and reports itself unhealthy with Postgres and Valkey down, as it always has", async () => {
			const port = await closedPort();

			const api = await start({
				DATABASE_URL: `postgres://engageed:engageed@127.0.0.1:${port}/engageed`,
				REDIS_URL: `redis://127.0.0.1:${port}`,
			});

			expect(await untilListening(api)).toBe(503);
			await api.kill();
		});

		it("asks a Postgres that stops answering for the plugins, and starts without them", async () => {
			const stuck = await Promise.all([stuckPostgres("on_connecting"), stuckPostgres("on_querying")]);
			try {
				await Promise.all(
					stuck.map(async (server) => {
						const api = await start({ DATABASE_URL: server.url });
						// Before anything asks for its health, which asks Postgres too.
						await expect.poll(() => server.connections(), { timeout: START_TIMEOUT_MS, interval: 50 }).toBeGreaterThan(0);
						expect(await untilListening(api, 100_000)).toBe(503);
						await api.kill();
					}),
				);
			} finally {
				await Promise.all(stuck.map((server) => server.close()));
			}
		});

		it("ends when it is told to stop while it waits for such a Postgres", async () => {
			const stuck = await stuckPostgres("on_querying");
			try {
				const api = await start({ DATABASE_URL: stuck.url });
				await expect.poll(() => stuck.connections(), { timeout: START_TIMEOUT_MS, interval: 50 }).toBeGreaterThan(0);

				expect(await api.terminate()).toEqual({ status: 0, signal: null });
			} finally {
				await stuck.close();
			}
		});
	});
});
