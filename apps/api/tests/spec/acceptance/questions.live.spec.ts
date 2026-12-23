import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import type { Redis } from "ioredis";
import { asc, count, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { collectionSchema, errorResponseSchema, MAX_QUESTIONS_PER_COLLECTION, type QuestionEnvelope as Question } from "@engageed/shared";
import { mcqContentSchema, mcqOptionSchema, mcqQuestionSchema, type McqQuestion } from "@engageed/plugin-mcq";
import { createApp } from "../../../src/app";
import { collections, participants, questions, sessions } from "@engageed/db";
import { COLLECTION_NOT_FOUND, createCollectionsRouter } from "../../../src/routes/collections";
import {
	createQuestionsRouter,
	QUESTION_LIMIT_REACHED,
	QUESTION_NOT_FOUND,
	QUESTION_OPEN_NO_DELETE,
	QUESTION_OPEN_NO_EDIT,
	QUESTIONS_CHANGED,
} from "../../../src/routes/questions";
import { createAuthService } from "../../../src/services/auth";
import { createCollectionStore } from "../../../src/services/collections";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createQuestionStore } from "../../../src/services/questions";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore } from "../../../src/services/sessions";
import { createRedisSignInFlowStore } from "../../../src/services/sign-in-flows";
import { createUserStore } from "../../../src/services/users";
import { createFakeOidc, DEFAULT_LIMITS, TEST_COOKIE } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { insertPinnedResponse } from "../../support/pins";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F5 "MCQ authoring" against real Postgres and Valkey: a
// throwaway database and a key prefix of this run's own, and two API replicas
// (separate apps, each with its own Valkey connection, sharing the database),
// as two API containers would be. Sessions, participants and responses are
// inserted directly with Drizzle, since no feature writes them yet. Skipped
// when the services do not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("questions acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const strictQuestion = mcqQuestionSchema
	.extend({ content: mcqContentSchema.extend({ options: z.array(mcqOptionSchema.strict()).min(2).max(10) }).strict() })
	.strict();
const strictQuestionResponse = z.object({ question: strictQuestion }).strict();
const strictListResponse = z.object({ questions: z.array(strictQuestion) }).strict();
const strictCollectionResponse = z.object({ collection: collectionSchema.strict() }).strict();

const base = (cid: string) => `/api/collections/${cid}/questions`;
const one = (cid: string, qid: string) => `${base(cid)}/${qid}`;

const list = (app: Express, cid: string, cookie: string) => request(app).get(base(cid)).set("Cookie", cookie);
const create = (app: Express, cid: string, body: object, cookie: string) => request(app).post(base(cid)).set("Cookie", cookie).send(body);
const read = (app: Express, cid: string, qid: string, cookie: string) => request(app).get(one(cid, qid)).set("Cookie", cookie);
const replace = (app: Express, cid: string, qid: string, body: object, cookie: string) =>
	request(app).put(one(cid, qid)).set("Cookie", cookie).send(body);
const remove = (app: Express, cid: string, qid: string, cookie: string) =>
	request(app).delete(one(cid, qid)).set("Cookie", cookie).set("Content-Type", "application/json").send({});
const reorder = (app: Express, cid: string, questionIds: unknown, cookie: string) =>
	request(app).put(`${base(cid)}/order`).set("Cookie", cookie).send({ questionIds });

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

type Opt = { id?: string; text: string; correct: boolean };
const mcq = (prompt: string, options: Opt[]) => ({ type: "io.github.m-messer.engageed.mcq", prompt, content: { options } });
const opts = (n: number, correct: (i: number) => boolean = (i) => i === 0): Opt[] =>
	Array.from({ length: n }, (_, i) => ({ text: `Option ${i + 1}`, correct: correct(i) }));

describe.skipIf(!reachable)("questions acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	const connections: Redis[] = [];
	const oidc = createFakeOidc();

	function replica(): Express {
		const redis = createRequestRedisConnection(redisUrl, "acceptance");
		connections.push(redis);
		return createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users: createUserStore(postgres.db),
				sessions: createRedisSessionStore(redis, { ttlSeconds: 600, keyPrefix }),
				flows: createRedisSignInFlowStore(redis, { keyPrefix }),
				oidc,
				limiter: createRedisRateLimiter(redis),
				limits: DEFAULT_LIMITS,
				keyPrefix,
			}),
			cookie: TEST_COOKIE,
			routers: [
				{ path: "/api/collections", router: createCollectionsRouter({ collections: createCollectionStore(postgres.db) }) },
				{
					path: "/api/collections/:collectionId/questions",
					router: createQuestionsRouter({ questions: createQuestionStore(postgres.db) }),
				},
			],
			errors: { log: () => undefined },
		});
	}

	/**
	 * Every column of a collection's question rows, as text, in id order: for byte-for-byte comparisons.
	 * Postgres's whole-row text has no builder, and keeps the timestamps' microseconds that a Date would drop.
	 */
	const questionRows = async (collectionId: string) =>
		postgres.db
			.select({ row: sql<string>`${questions}::text` })
			.from(questions)
			.where(eq(questions.collectionId, collectionId))
			.orderBy(asc(questions.id));
	const collectionRow = async (id: string) =>
		(await postgres.db.select({ row: sql<string>`${collections}::text` }).from(collections).where(eq(collections.id, id)))[0];
	const positions = async (collectionId: string) =>
		(
			await postgres.db
				.select({ position: questions.position })
				.from(questions)
				.where(eq(questions.collectionId, collectionId))
				.orderBy(asc(questions.position))
		).map((r) => r.position);

	let one1: Express;
	let two: Express;

	async function collection(app: Express, who: SignedInInstructor, title = "Week 1") {
		return strictCollectionResponse.parse(
			(await request(app).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201)).body,
		).collection;
	}
	async function collectionUpdatedAt(app: Express, who: SignedInInstructor, id: string) {
		return Date.parse(
			strictCollectionResponse.parse((await request(app).get(`/api/collections/${id}`).set("Cookie", who.cookie).expect(200)).body)
				.collection.updatedAt,
		);
	}
	async function made(app: Express, who: SignedInInstructor, cid: string, body: object = mcq("Which is a vector?", opts(3))) {
		const res = await create(app, cid, body, who.cookie);
		expect(res.status, res.text).toBe(201);
		return strictQuestionResponse.parse(res.body).question;
	}
	async function listed(app: Express, who: SignedInInstructor, cid: string) {
		return strictListResponse.parse((await list(app, cid, who.cookie).expect(200)).body).questions;
	}
	async function got(app: Express, who: SignedInInstructor, cid: string, qid: string) {
		return strictQuestionResponse.parse((await read(app, cid, qid, who.cookie).expect(200)).body).question;
	}

	/** A session of the collection, as F6 will create one; `open` makes the question its current one. */
	async function addSession(ownerId: string, collectionId: string, open?: string, status: "draft" | "live" | "ended" = "live") {
		const [session] = await postgres.db
			.insert(sessions)
			.values({
				ownerId,
				collectionId,
				joinCode: randomBytes(4).toString("hex").toUpperCase(),
				status,
				currentQuestionId: open ?? null,
			})
			.returning();
		return session;
	}
	/** A student's answer to the question, as F8 will record one. */
	async function addResponse(ownerId: string, question: McqQuestion) {
		const session = await addSession(ownerId, question.collectionId, undefined, "ended");
		const [participant] = await postgres.db.insert(participants).values({ sessionId: session.id, displayName: "Student" }).returning();
		// On a version pinned to the session, as its first open would make (F10).
		await insertPinnedResponse(postgres.db, {
			sessionId: session.id,
			collectionId: question.collectionId,
			participantId: participant.id,
			questionId: question.id,
			answer: { optionIds: [question.content.options[0].id] },
		});
		return session;
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		[one1, two] = [replica(), replica()];
	});

	afterAll(async () => {
		const keys = connections[0] ? await connections[0].keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await connections[0].del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit()));
		await postgres?.close();
		await database?.drop();
	});

	it("AC1/2/3/5: create, list, read, replace and delete across two replicas, with positions kept contiguous", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);

		const a = await made(one1, ada, c.id, mcq("  A?\r\nsecond line ", opts(3, () => false)));
		expect(a).toMatchObject({ position: 0, prompt: "A?\nsecond line", collectionId: c.id, hasResponses: false });
		const ids = a.content.options.map((o) => o.id);
		expect(new Set(ids).size).toBe(3);
		const b = await made(two, ada, c.id, mcq("B?", opts(10, () => true)));
		const cc = await made(one1, ada, c.id, mcq("p".repeat(2000), [{ text: "o".repeat(500), correct: false }, { text: "x", correct: true }]));
		expect([b.position, cc.position]).toEqual([1, 2]);
		expect(cc.prompt).toHaveLength(2000);

		expect((await listed(two, ada, c.id)).map((q) => q.id)).toEqual([a.id, b.id, cc.id]);
		expect(await got(two, ada, c.id, a.id)).toEqual(a);

		const [o1, o2, o3] = a.content.options;
		const replaced = strictQuestionResponse.parse(
			(
				await replace(
					two,
					c.id,
					a.id,
					mcq("A replaced", [
						{ id: o3.id.toUpperCase(), text: "third", correct: true },
						{ text: "new", correct: false },
						{ id: o1.id, text: "first", correct: true },
					]),
					ada.cookie,
				).expect(200)
			).body,
		).question;
		expect(replaced).toMatchObject({ id: a.id, position: 0, prompt: "A replaced", createdAt: a.createdAt });
		expect(Date.parse(replaced.updatedAt)).toBeGreaterThan(Date.parse(a.updatedAt));
		expect(replaced.content.options.map((o) => o.id)).toEqual([o3.id, expect.any(String), o1.id]);
		expect([o1.id, o2.id, o3.id]).not.toContain(replaced.content.options[1].id);
		expect(await got(one1, ada, c.id, a.id)).toEqual(replaced);
		const stored = (await postgres.db.select({ content: questions.content }).from(questions).where(eq(questions.id, a.id)))[0]
			.content as { options: { id: string }[] };
		expect(stored.options.map((o: { id: string }) => o.id)).toEqual(replaced.content.options.map((o) => o.id));

		const del = await remove(one1, c.id, b.id, ada.cookie);
		expect(del.status).toBe(204);
		expect(del.text).toBe("");
		expect(await positions(c.id)).toEqual([0, 1]);
		expect((await listed(two, ada, c.id)).map((q) => [q.id, q.position])).toEqual([
			[a.id, 0],
			[cc.id, 1],
		]);
		expectJsonError(await remove(two, c.id, b.id, ada.cookie), 404, QUESTION_NOT_FOUND);
		expectJsonError(await read(two, c.id, b.id, ada.cookie), 404, QUESTION_NOT_FOUND);
		expect((await made(two, ada, c.id)).position).toBe(2);
	});

	it("AC3: an option id that is not one of this question's options is refused and nothing is stored", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const bob = await signIn(one1, oidc, "Bob");
		const c = await collection(one1, ada);
		const q = await made(one1, ada, c.id);
		const sibling = await made(one1, ada, c.id);
		const bobs = await made(one1, bob, (await collection(one1, bob)).id);
		const before = await questionRows(c.id);
		const keep = q.content.options[0];
		const outcomes = [];
		for (const [label, foreignId] of [
			["a made-up id", randomUUID()],
			["an option of another question in the collection", sibling.content.options[1].id],
			["an option of another instructor's question", bobs.content.options[0].id],
		] as const) {
			const res = await replace(two, c.id, q.id, mcq("Changed", [keep, { id: foreignId, text: "Smuggled", correct: false }]), ada.cookie);
			outcomes.push({ label, status: res.status });
		}
		expect(outcomes).toEqual(outcomes.map(({ label }) => ({ label, status: 400 })));
		expect(await questionRows(c.id)).toEqual(before);
	});

	it("AC4: reorder across replicas, any letter case; bad lists are refused and the order stays", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const bob = await signIn(two, oidc, "Bob");
		const c = await collection(one1, ada);
		const qs = [];
		for (const p of ["A", "B", "C", "D"]) {
			qs.push(await made(one1, ada, c.id, mcq(p, opts(2))));
		}
		const [a, b, cc, d] = qs.map((q) => q.id);

		const res = await reorder(two, c.id, [d.toUpperCase(), b, a.toUpperCase(), cc], ada.cookie);
		expect(res.status, res.text).toBe(200);
		const out = strictListResponse.parse(res.body).questions;
		expect(out.map((q) => [q.prompt, q.position])).toEqual([
			["D", 0],
			["B", 1],
			["A", 2],
			["C", 3],
		]);
		expect(await listed(one1, ada, c.id)).toEqual(out);

		const before = await questionRows(c.id);
		const bobs = await made(two, bob, (await collection(two, bob)).id);
		for (const ids of [
			[d, b, a],
			[d, b, a, cc, randomUUID()],
			[d, b, a, randomUUID()],
			[d, b, a, a],
			[d, b, a, cc, cc.toUpperCase()],
			[d, b, a, bobs.id],
			[d, b, a, cc, bobs.id],
			[],
		]) {
			const refused = await reorder(one1, c.id, ids, ada.cookie);
			expect([400, 409], refused.text).toContain(refused.status);
			expectJsonError(refused, refused.status);
			if (refused.status === 409) {
				expect(refused.body.error).toBe(QUESTIONS_CHANGED);
			}
		}
		expect(await questionRows(c.id)).toEqual(before);
		expect((await listed(two, bob, bobs.collectionId)).map((q) => q.position)).toEqual([0]);
	});

	it("AC4/5: concurrent creates, deletes and reorders on two replicas leave contiguous positions", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);
		const createdAll = await Promise.all(
			Array.from({ length: 12 }, (_, i) => create(i % 2 ? one1 : two, c.id, mcq(`Q${i}`, opts(2)), ada.cookie)),
		);
		expect(createdAll.map((r) => r.status)).toEqual(Array(12).fill(201));
		expect(createdAll.map((r) => r.body.question.position).sort((x: number, y: number) => x - y)).toEqual([...Array(12).keys()]);
		expect(await positions(c.id)).toEqual([...Array(12).keys()]);

		const all = await listed(one1, ada, c.id);
		const deletions = await Promise.all(all.filter((_, i) => i % 3 === 0).map((q, i) => remove(i % 2 ? one1 : two, c.id, q.id, ada.cookie)));
		expect(deletions.map((r) => r.status)).toEqual(Array(4).fill(204));
		expect(await positions(c.id)).toEqual([...Array(8).keys()]);

		const left = (await listed(two, ada, c.id)).map((q) => q.id);
		const results = await Promise.all([
			reorder(one1, c.id, [...left].reverse(), ada.cookie),
			reorder(two, c.id, [...left.slice(1), left[0]], ada.cookie),
		]);
		expect(results.map((r) => r.status)).toEqual([200, 200]);
		expect(await positions(c.id)).toEqual([...Array(8).keys()]);
	});

	it("AC6: the 201st question is refused with QUESTION_LIMIT_REACHED, also under concurrency", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);
		for (let i = 0; i < MAX_QUESTIONS_PER_COLLECTION - 3; i++) {
			await postgres.db.insert(questions).values({
				collectionId: c.id,
				type: "io.github.m-messer.engageed.mcq",
				position: i,
				prompt: `Q${i}`,
				content: { options: [{ id: randomUUID(), text: "a", correct: true }, { id: randomUUID(), text: "b", correct: false }] },
			});
		}
		// Five at once on two replicas for the last three places.
		const racing = await Promise.all(
			Array.from({ length: 5 }, (_, i) => create(i % 2 ? one1 : two, c.id, mcq(`Last ${i}`, opts(2)), ada.cookie)),
		);
		expect(racing.filter((r) => r.status === 201)).toHaveLength(3);
		for (const r of racing.filter((x) => x.status !== 201)) {
			expectJsonError(r, 409, QUESTION_LIMIT_REACHED);
		}
		expect(await positions(c.id)).toEqual([...Array(200).keys()]);

		expectJsonError(await create(two, c.id, mcq("201st", opts(2)), ada.cookie), 409, QUESTION_LIMIT_REACHED);
		expect(Number((await postgres.db.select({ n: count() }).from(questions).where(eq(questions.collectionId, c.id)))[0].n)).toBe(200);

		const last = (await listed(one1, ada, c.id)).at(-1)!;
		await remove(one1, c.id, last.id, ada.cookie).expect(204);
		expect((await made(two, ada, c.id, mcq("Fits", opts(2)))).position).toBe(199);
	});

	// Since F10 (ADR-010) having responses no longer locks a question: only being open in a session does.
	it("AC7: an answered question can be reordered, replaced and then deleted", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);
		const q = await made(one1, ada, c.id, mcq("Answered", opts(3)));
		const other = await made(one1, ada, c.id, mcq("Other", opts(2)));
		await addResponse(ada.id, q);
		expect((await got(two, ada, c.id, q.id)).hasResponses).toBe(true);

		const res = await reorder(two, c.id, [other.id, q.id], ada.cookie).expect(200);
		expect(strictListResponse.parse(res.body).questions.map((x) => [x.id, x.position, x.hasResponses])).toEqual([
			[other.id, 0, false],
			[q.id, 1, true],
		]);
		const replaced = await replace(two, c.id, q.id, mcq("Changed", opts(2)), ada.cookie).expect(200);
		expect(strictQuestionResponse.parse(replaced.body).question).toMatchObject({ prompt: "Changed", position: 1, hasResponses: true });
		await remove(one1, c.id, q.id, ada.cookie).expect(204);
		expect((await listed(two, ada, c.id)).map((x) => x.id)).toEqual([other.id]);
	});

	it("AC7: the open question of a session cannot be replaced or deleted; once closed it can", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);
		const q = await made(one1, ada, c.id, mcq("Open now", opts(2)));
		const session = await addSession(ada.id, c.id, q.id, "live");
		const before = await questionRows(c.id);

		expectJsonError(await replace(one1, c.id, q.id, mcq("Changed", opts(2)), ada.cookie), 409, QUESTION_OPEN_NO_EDIT);
		expectJsonError(await remove(two, c.id, q.id, ada.cookie), 409, QUESTION_OPEN_NO_DELETE);
		expect(await questionRows(c.id)).toEqual(before);
		expect((await got(two, ada, c.id, q.id)).hasResponses).toBe(false);

		await postgres.db.update(sessions).set({ currentQuestionId: null }).where(eq(sessions.id, session.id));
		await replace(two, c.id, q.id, mcq("Changed after closing", opts(2)), ada.cookie).expect(200);
		await remove(one1, c.id, q.id, ada.cookie).expect(204);
	});

	it("AC7: a question both answered and open refuses PUT and DELETE with the open-in-a-session messages", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);
		const q = await made(one1, ada, c.id);
		await addResponse(ada.id, q);
		await addSession(ada.id, c.id, q.id, "live");
		expectJsonError(await replace(one1, c.id, q.id, mcq("X", opts(2)), ada.cookie), 409, QUESTION_OPEN_NO_EDIT);
		expectJsonError(await remove(one1, c.id, q.id, ada.cookie), 409, QUESTION_OPEN_NO_DELETE);
	});

	it("AC8: creating, replacing, reordering and deleting each move the collection's updatedAt forward", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);
		let last = await collectionUpdatedAt(two, ada, c.id);
		const forward = async (label: string) => {
			const now = await collectionUpdatedAt(label.length % 2 ? one1 : two, ada, c.id);
			expect(now, label).toBeGreaterThan(last);
			last = now;
		};

		const a = await made(one1, ada, c.id);
		await forward("create");
		const b = await made(two, ada, c.id);
		await forward("second create");
		await replace(one1, c.id, a.id, mcq("Replaced", a.content.options), ada.cookie).expect(200);
		await forward("replace");
		await reorder(two, c.id, [b.id, a.id], ada.cookie).expect(200);
		await forward("reorder");
		await remove(one1, c.id, b.id, ada.cookie).expect(204);
		await forward("delete");

		// Refused writes do not move it.
		await addSession(ada.id, c.id, a.id, "live");
		expectJsonError(await replace(two, c.id, a.id, mcq("No", opts(2)), ada.cookie), 409);
		expectJsonError(await remove(two, c.id, a.id, ada.cookie), 409);
		expectJsonError(await remove(two, c.id, randomUUID(), ada.cookie), 404);
		expect(await collectionUpdatedAt(one1, ada, c.id)).toBe(last);

		// The home page's newest-first order follows.
		const older = await collection(one1, ada, "Older");
		await made(two, ada, c.id);
		const home = await request(one1).get("/api/collections").set("Cookie", ada.cookie).expect(200);
		expect(home.body.collections.map((x: { id: string }) => x.id).slice(0, 2)).toEqual([c.id, older.id]);
	});

	it("AC9: neither instructor can reach the other's questions on either replica; 404s identical to unknown; rows byte-for-byte unchanged", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const bob = await signIn(two, oidc, "Bob");
		const adas = await collection(one1, ada, "Ada's");
		const bobs = await collection(two, bob, "Bob's");
		const adaQs = [await made(one1, ada, adas.id, mcq("Ada secret", opts(3))), await made(one1, ada, adas.id)];
		const bobQs = [await made(two, bob, bobs.id, mcq("Bob secret", opts(3))), await made(two, bob, bobs.id)];

		for (const [actor, owner, mine, myQs, theirs, theirQs] of [
			[ada, bob, adas, adaQs, bobs, bobQs],
			[bob, ada, bobs, bobQs, adas, adaQs],
		] as const) {
			const beforeQuestions = await questionRows(theirs.id);
			const beforeCollection = await collectionRow(theirs.id);
			const myBefore = await questionRows(mine.id);
			const q = theirQs[0];
			const body = mcq("Hijacked", opts(2));
			for (const app of [one1, two]) {
				const uc = randomUUID();
				const uq = randomUUID();
				const pairs: Array<[string, Response, Response]> = [
					["list", await list(app, theirs.id, actor.cookie), await list(app, uc, actor.cookie)],
					["create", await create(app, theirs.id, body, actor.cookie), await create(app, uc, body, actor.cookie)],
					[
						"reorder",
						await reorder(app, theirs.id, theirQs.map((x) => x.id).reverse(), actor.cookie),
						await reorder(app, uc, theirQs.map((x) => x.id).reverse(), actor.cookie),
					],
					["read", await read(app, theirs.id, q.id, actor.cookie), await read(app, uc, uq, actor.cookie)],
					["replace", await replace(app, theirs.id, q.id, body, actor.cookie), await replace(app, uc, uq, body, actor.cookie)],
					[
						"replace with their option ids",
						await replace(app, theirs.id, q.id, mcq("Hijacked", q.content.options), actor.cookie),
						await replace(app, uc, uq, mcq("Hijacked", q.content.options), actor.cookie),
					],
					["delete", await remove(app, theirs.id, q.id, actor.cookie), await remove(app, uc, uq, actor.cookie)],
					["read via own collection", await read(app, mine.id, q.id, actor.cookie), await read(app, mine.id, uq, actor.cookie)],
					["replace via own collection", await replace(app, mine.id, q.id, body, actor.cookie), await replace(app, mine.id, uq, body, actor.cookie)],
					["delete via own collection", await remove(app, mine.id, q.id, actor.cookie), await remove(app, mine.id, uq, actor.cookie)],
					[
						"own question via their collection",
						await replace(app, theirs.id, myQs[0].id, body, actor.cookie),
						await replace(app, uc, uq, body, actor.cookie),
					],
					[
						"read (upper-case ids)",
						await read(app, theirs.id.toUpperCase(), q.id.toUpperCase(), actor.cookie),
						await read(app, uc, uq, actor.cookie),
					],
				];
				for (const [name, other, missing] of pairs) {
					expectJsonError(other, 404);
					expect({ name, status: other.status, text: other.text }).toEqual({ name, status: missing.status, text: missing.text });
					expect(other.text).not.toMatch(/secret/);
					expect(other.text).not.toContain(owner.id);
				}
				expect(pairs[0][1].body.error).toBe(COLLECTION_NOT_FOUND);
				expect(pairs[3][1].body.error).toBe(QUESTION_NOT_FOUND);

				const smuggle = await reorder(app, mine.id, [...myQs.map((x) => x.id), q.id], actor.cookie);
				expect([400, 409]).toContain(smuggle.status);
			}
			expect(await questionRows(theirs.id)).toEqual(beforeQuestions);
			expect(await collectionRow(theirs.id)).toEqual(beforeCollection);
			expect(await questionRows(mine.id)).toEqual(myBefore);
			expect((await listed(one1, owner, theirs.id)).map((x) => x.id)).toEqual(theirQs.map((x) => x.id));
		}
	});

	it("AC9: another instructor's answered, open or full collection is still a 404, never a 409", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const bob = await signIn(two, oidc, "Bob");
		const bobs = await collection(two, bob);
		const answered = await made(two, bob, bobs.id);
		const open = await made(two, bob, bobs.id);
		await addResponse(bob.id, answered);
		await addSession(bob.id, bobs.id, open.id, "live");
		const missingPut = await replace(one1, randomUUID(), randomUUID(), mcq("X", opts(2)), ada.cookie);
		const missingDelete = await remove(one1, randomUUID(), randomUUID(), ada.cookie);
		for (const q of [answered, open]) {
			expect((await replace(one1, bobs.id, q.id, mcq("X", opts(2)), ada.cookie)).text).toBe(missingPut.text);
			expect((await remove(two, bobs.id, q.id, ada.cookie)).text).toBe(missingDelete.text);
		}
		for (let i = 2; i < MAX_QUESTIONS_PER_COLLECTION; i++) {
			await postgres.db.insert(questions).values({
				collectionId: bobs.id,
				type: "io.github.m-messer.engageed.mcq",
				position: i,
				prompt: "Q",
				content: { options: [{ id: randomUUID(), text: "a", correct: true }, { id: randomUUID(), text: "b", correct: false }] },
			});
		}
		expectJsonError(await create(one1, bobs.id, mcq("X", opts(2)), ada.cookie), 404, COLLECTION_NOT_FOUND);
		expectJsonError(await create(two, bobs.id, mcq("X", opts(2)), bob.cookie), 409, QUESTION_LIMIT_REACHED);
	});

	it("AC9: after logout on one replica, every question route is 401 on the other and changes nothing", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);
		const q = await made(one1, ada, c.id);
		const before = await questionRows(c.id);
		await request(one1).post("/api/auth/logout").set("Cookie", ada.cookie).send({}).expect(204);
		for (const res of [
			await list(two, c.id, ada.cookie),
			await create(two, c.id, mcq("After logout", opts(2)), ada.cookie),
			await reorder(two, c.id, [q.id], ada.cookie),
			await read(two, c.id, q.id, ada.cookie),
			await replace(two, c.id, q.id, mcq("After logout", opts(2)), ada.cookie),
			await remove(two, c.id, q.id, ada.cookie),
		]) {
			expectJsonError(res, 401);
		}
		for (const res of [await request(two).get(base(c.id)), await request(two).delete(one(c.id, q.id)).send({})]) {
			expectJsonError(res, 401);
		}
		expect(await questionRows(c.id)).toEqual(before);
	});

	it("AC10: bad bodies are 400 with the shared message, wrong Content-Type 415, malformed ids 404, against Postgres", async () => {
		const ada = await signIn(one1, oidc, "Ada");
		const c = await collection(one1, ada);
		const q = await made(one1, ada, c.id);
		const before = await questionRows(c.id);

		expectJsonError(await create(one1, c.id, mcq("Q", opts(1)), ada.cookie), 400, "A multiple-choice question needs at least 2 options.");
		expectJsonError(await replace(two, c.id, q.id, mcq("Q", opts(11)), ada.cookie), 400, "A multiple-choice question can have at most 10 options.");
		expectJsonError(await create(two, c.id, mcq("x".repeat(2001), opts(2)), ada.cookie), 400, "The question must be at most 2000 characters long.");
		expectJsonError(await create(two, c.id, mcq("   ", opts(2)), ada.cookie), 400, "You must enter the question.");
		expectJsonError(
			await replace(one1, c.id, q.id, mcq("Q", [{ text: "o".repeat(501), correct: true }, { text: "b", correct: false }]), ada.cookie),
			400,
			"An option must be at most 500 characters long.",
		);

		for (const res of [
			await request(one1).post(base(c.id)).set("Cookie", ada.cookie).set("Content-Type", "text/plain").send(JSON.stringify(mcq("S", opts(2)))),
			await request(one1).put(one(c.id, q.id)).set("Cookie", ada.cookie).set("Content-Type", "application/x-www-form-urlencoded").send("prompt=S"),
			await request(one1).put(`${base(c.id)}/order`).set("Cookie", ada.cookie).set("Content-Type", "text/plain").send("{}"),
			await request(one1).delete(one(c.id, q.id)).set("Cookie", ada.cookie),
		]) {
			expectJsonError(res, 415);
		}

		for (const id of ["abc", "1", "..%2Fx", "a".repeat(2000), `${q.id}x`, `${q.id}%00`, "%27%3B--"]) {
			expectJsonError(await read(one1, c.id, id, ada.cookie), 404);
			expectJsonError(await replace(two, c.id, id, mcq("C", opts(2)), ada.cookie), 404);
			expectJsonError(await remove(one1, c.id, id, ada.cookie), 404);
			expectJsonError(await list(two, id, ada.cookie), 404);
			expectJsonError(await create(one1, id, mcq("C", opts(2)), ada.cookie), 404);
			expectJsonError(await reorder(two, id, [q.id], ada.cookie), 404);
			expectJsonError(await read(one1, id, q.id, ada.cookie), 404);
		}
		expect(await questionRows(c.id)).toEqual(before);
	});
});
