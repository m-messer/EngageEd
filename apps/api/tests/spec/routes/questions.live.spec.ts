import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { asc, eq, getTableColumns, isNotNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
	collectionResponseSchema,
	MAX_QUESTIONS_PER_COLLECTION,
	questionListResponseSchema,
	questionResponseSchema,
	type QuestionEnvelope as Question,
} from "@engageed/shared";
import { mcqContentSchema } from "@engageed/plugin-mcq";
import { collections, databaseNow, participants, questions, schema, sessions } from "@engageed/db";
import { COLLECTION_NOT_FOUND } from "../../../src/routes/collections";
import {
	QUESTION_LIMIT_REACHED,
	QUESTION_NOT_FOUND,
	QUESTION_OPEN_NO_DELETE,
	QUESTION_OPEN_NO_EDIT,
	QUESTIONS_CHANGED,
} from "../../../src/routes/questions";
import { createCollectionStore } from "../../../src/services/collections";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createQuestionStore } from "../../../src/services/questions";
import { createUserStore } from "../../../src/services/users";
import type { FakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createQuestion, createQuestionsTestApp, mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";
import { insertPinnedResponse } from "../../support/pins";

// Integration test: the question routes over the real user, collection and
// question stores in a throwaway Postgres database. Sessions stay in memory.
// The in-memory fake checks ownership in JavaScript; these prove the SQL.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("question routes (database required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

describe.skipIf(!reachable)("question routes against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let oidc: FakeOidc;
	let ada: SignedInInstructor;
	let bob: SignedInInstructor;
	const logged: string[] = [];

	const json = { "Content-Type": "application/json" };

	async function newCollection(who: SignedInInstructor, title = "Collection") {
		const res = await request(app).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		return collectionResponseSchema.parse(res.body).collection;
	}

	async function collectionUpdatedAt(who: SignedInInstructor, id: string): Promise<number> {
		const res = await request(app).get(`/api/collections/${id}`).set("Cookie", who.cookie).expect(200);
		return Date.parse(collectionResponseSchema.parse(res.body).collection.updatedAt);
	}

	async function storedPositions(collectionId: string) {
		return postgres.db
			.select({ position: questions.position })
			.from(questions)
			.where(eq(questions.collectionId, collectionId))
			.orderBy(asc(questions.position));
	}

	async function list(who: SignedInInstructor, collectionId: string): Promise<Question[]> {
		const res = await request(app).get(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie).expect(200);
		return questionListResponseSchema.parse(res.body).questions;
	}

	/** Both tables in full, for proving a refused request changed nothing. */
	async function snapshot() {
		const questionRows = await postgres.db
			// The content's jsonb text as well as its parsed value, as the stored row has it.
			.select({ ...getTableColumns(questions), content_text: sql<string>`${questions.content}::text` })
			.from(questions)
			.orderBy(asc(questions.id));
		const collectionRows = await postgres.db.select().from(collections).orderBy(asc(collections.id));
		return { questions: questionRows, collections: collectionRows };
	}

	/** A session of the collection with one participant, for inserting responses and opening questions. */
	async function sessionFor(owner: SignedInInstructor, collectionId: string) {
		const code = `S${randomUUID().slice(0, 6).toUpperCase().replace(/-/g, "Z")}`;
		const [session] = await postgres.db
			.insert(sessions)
			.values({ ownerId: owner.id, collectionId, joinCode: code, status: "live" })
			.returning({ id: sessions.id });
		const [participant] = await postgres.db
			.insert(participants)
			.values({ sessionId: session.id, displayName: "Sam" })
			.returning({ id: participants.id });
		return { sessionId: session.id, participantId: participant.id };
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		({ app, oidc } = createQuestionsTestApp({
			users: createUserStore(postgres.db),
			collections: createCollectionStore(postgres.db),
			questions: createQuestionStore(postgres.db),
			errors: { log: (message) => logged.push(message) },
		}));
		ada = await signIn(app, oidc, "Ada");
		bob = await signIn(app, oidc, "Bob");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	it("creates, lists in order, reads, replaces and deletes, closing up positions", async () => {
		const collection = await newCollection(ada);
		expect(await list(ada, collection.id)).toEqual([]);

		const first = await createQuestion(app, ada, collection.id, mcqInput("First?", 2));
		const second = await createQuestion(app, ada, collection.id, mcqInput("Second?", 3));
		const third = await createQuestion(app, ada, collection.id, mcqInput("Third?", 4));
		expect([first.position, second.position, third.position]).toEqual([0, 1, 2]);
		expect(first).toMatchObject({ collectionId: collection.id, type: "io.github.m-messer.engageed.mcq", prompt: "First?", hasResponses: false });
		expect(first.createdAt).toBe(first.updatedAt);

		expect((await list(ada, collection.id)).map(({ id }) => id)).toEqual([first.id, second.id, third.id]);

		const got = await request(app).get(`/api/collections/${collection.id}/questions/${second.id}`).set("Cookie", ada.cookie).expect(200);
		expect(questionResponseSchema.parse(got.body).question).toEqual(second);

		await request(app).delete(`/api/collections/${collection.id}/questions/${first.id}`).set("Cookie", ada.cookie).set(json).expect(204);
		const after = await list(ada, collection.id);
		expect(after.map(({ id, position }) => [id, position])).toEqual([
			[second.id, 0],
			[third.id, 1],
		]);
		await request(app).get(`/api/collections/${collection.id}/questions/${first.id}`).set("Cookie", ada.cookie).expect(404);
	});

	it("gives each option a new server id on create, ignoring an id sent", async () => {
		const collection = await newCollection(ada);
		const sent = randomUUID();
		const question = await createQuestion(app, ada, collection.id, {
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Q",
			content: { options: [{ id: sent, text: "A", correct: true }, { text: "B", correct: false }] },
		});
		const ids = question.type === "io.github.m-messer.engageed.mcq" ? mcqContentSchema.parse(question.content).options.map(({ id }) => id) : [];
		expect(ids).toHaveLength(2);
		expect(ids).not.toContain(sent);
		expect(new Set(ids).size).toBe(2);
	});

	it("keeps a sent option id the question has, gives new options new ids, and refuses a duplicate", async () => {
		const collection = await newCollection(ada);
		const question = await createQuestion(app, ada, collection.id, mcqInput("Q", 3));
		if (question.type !== "io.github.m-messer.engageed.mcq") {
			throw new Error("expected mcq");
		}
		const [keep, , dropped] = mcqContentSchema.parse(question.content).options;

		const res = await request(app)
			.put(`/api/collections/${collection.id}/questions/${question.id}`)
			.set("Cookie", ada.cookie)
			.send({
				type: "io.github.m-messer.engageed.mcq",
				prompt: "  Edited  ",
				content: {
					options: [
						{ text: "Brand new", correct: false },
						{ id: keep.id.toUpperCase(), text: "Kept, edited", correct: false },
						{ text: "Also new", correct: true },
					],
				},
			})
			.expect(200);
		const updated = questionResponseSchema.parse(res.body).question;
		if (updated.type !== "io.github.m-messer.engageed.mcq") {
			throw new Error("expected mcq");
		}
		const updatedOptions = mcqContentSchema.parse(updated.content).options;
		const [fresh, kept, alsoFresh] = updatedOptions;
		expect(updated.prompt).toBe("Edited");
		expect(updated.position).toBe(question.position);
		expect(kept).toEqual({ id: keep.id, text: "Kept, edited", correct: false });
		expect(fresh.id).not.toBe(keep.id);
		expect([keep.id, dropped.id, fresh.id]).not.toContain(alsoFresh.id);
		expect(updatedOptions.map(({ id }) => id)).not.toContain(dropped.id);
		expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(question.updatedAt));

		const duplicate = await request(app)
			.put(`/api/collections/${collection.id}/questions/${question.id}`)
			.set("Cookie", ada.cookie)
			.send({
				type: "io.github.m-messer.engageed.mcq",
				prompt: "Q",
				content: { options: [{ id: kept.id, text: "A", correct: true }, { id: kept.id.toUpperCase(), text: "B", correct: false }] },
			})
			.expect(400);
		expect(duplicate.body).toEqual({ error: "Each option can appear only once." });
	});

	it("moves the collection's updatedAt forward on every kind of change", async () => {
		const collection = await newCollection(ada);
		let last = await collectionUpdatedAt(ada, collection.id);
		const moved = async () => {
			const now = await collectionUpdatedAt(ada, collection.id);
			expect(now).toBeGreaterThan(last);
			last = now;
		};

		const a = await createQuestion(app, ada, collection.id);
		await moved();
		const b = await createQuestion(app, ada, collection.id);
		await moved();
		await request(app).put(`/api/collections/${collection.id}/questions/${a.id}`).set("Cookie", ada.cookie).send(mcqInput("Edit")).expect(200);
		await moved();
		await request(app)
			.put(`/api/collections/${collection.id}/questions/order`)
			.set("Cookie", ada.cookie)
			.send({ questionIds: [b.id, a.id] })
			.expect(200);
		await moved();
		await request(app).delete(`/api/collections/${collection.id}/questions/${a.id}`).set("Cookie", ada.cookie).set(json).expect(204);
		await moved();

		// A refused change leaves it alone.
		await request(app)
			.put(`/api/collections/${collection.id}/questions/order`)
			.set("Cookie", ada.cookie)
			.send({ questionIds: [] })
			.expect(409);
		expect(await collectionUpdatedAt(ada, collection.id)).toBe(last);
	});

	describe("across owners and collections", () => {
		it("answers GET, PUT and DELETE exactly as for an unknown id, and changes nothing", async () => {
			const adas = await newCollection(ada, "Ada's");
			const adasOther = await newCollection(ada, "Ada's other");
			const bobs = await newCollection(bob, "Bob's");
			const adaQuestion = await createQuestion(app, ada, adas.id);
			const bobQuestion = await createQuestion(app, bob, bobs.id);

			const unknown = `/api/collections/${adas.id}/questions/${randomUUID()}`;
			const cases = {
				"another instructor's collection": `/api/collections/${bobs.id}/questions/${bobQuestion.id}`,
				"another instructor's question under the caller's collection": `/api/collections/${adas.id}/questions/${bobQuestion.id}`,
				"the caller's question under the caller's other collection": `/api/collections/${adasOther.id}/questions/${adaQuestion.id}`,
				"a non-UUID question id": `/api/collections/${adas.id}/questions/not-a-uuid`,
				"a non-UUID collection id": `/api/collections/not-a-uuid/questions/${adaQuestion.id}`,
				"an unknown collection id": `/api/collections/${randomUUID()}/questions/${adaQuestion.id}`,
			};
			const attempts = {
				GET: (path: string) => request(app).get(path).set("Cookie", ada.cookie),
				PUT: (path: string) => request(app).put(path).set("Cookie", ada.cookie).send(mcqInput("Taken over")),
				DELETE: (path: string) => request(app).delete(path).set("Cookie", ada.cookie).set(json),
			};

			const before = await snapshot();
			for (const [method, attempt] of Object.entries(attempts)) {
				const baseline = await attempt(unknown);
				expect(baseline.status).toBe(404);
				expect(baseline.text).toBe(JSON.stringify({ error: QUESTION_NOT_FOUND }));
				for (const [name, path] of Object.entries(cases)) {
					const res = await attempt(path);
					expect(res.status, `${method} ${name}`).toBe(404);
					expect(res.text, `${method} ${name}`).toBe(baseline.text);
					expect(res.headers["content-length"], `${method} ${name}`).toBe(baseline.headers["content-length"]);
				}
			}
			expect(await snapshot()).toEqual(before);
		});

		it("answers list, create and reorder on another instructor's collection as for an unknown one", async () => {
			const bobs = await newCollection(bob, "Bob's");
			const bobQuestion = await createQuestion(app, bob, bobs.id);
			const before = await snapshot();

			for (const collectionId of [bobs.id, randomUUID(), "not-a-uuid"]) {
				const base = `/api/collections/${collectionId}/questions`;
				for (const res of [
					await request(app).get(base).set("Cookie", ada.cookie),
					await request(app).post(base).set("Cookie", ada.cookie).send(mcqInput()),
					await request(app).put(`${base}/order`).set("Cookie", ada.cookie).send({ questionIds: [bobQuestion.id] }),
				]) {
					expect(res.status, collectionId).toBe(404);
					expect(res.text).toBe(JSON.stringify({ error: COLLECTION_NOT_FOUND }));
				}
			}
			expect(await snapshot()).toEqual(before);
		});

		it("refuses a reorder that includes another collection's or owner's question, moving nothing", async () => {
			const adas = await newCollection(ada);
			const adasOther = await newCollection(ada);
			const bobs = await newCollection(bob);
			const a = await createQuestion(app, ada, adas.id);
			const b = await createQuestion(app, ada, adas.id);
			const other = await createQuestion(app, ada, adasOther.id);
			const bobQuestion = await createQuestion(app, bob, bobs.id);
			const before = await snapshot();

			for (const questionIds of [
				[b.id, bobQuestion.id],
				[b.id, other.id],
				[b.id, a.id, bobQuestion.id],
			]) {
				const res = await request(app)
					.put(`/api/collections/${adas.id}/questions/order`)
					.set("Cookie", ada.cookie)
					.send({ questionIds })
					.expect(409);
				expect(res.body).toEqual({ error: QUESTIONS_CHANGED });
			}
			// Bob cannot reorder Ada's collection with her own ids either.
			await request(app)
				.put(`/api/collections/${adas.id}/questions/order`)
				.set("Cookie", bob.cookie)
				.send({ questionIds: [b.id, a.id] })
				.expect(404);
			expect(await snapshot()).toEqual(before);
		});
	});

	describe("reorder", () => {
		it("puts the questions in the new order, contiguous from 0", async () => {
			const collection = await newCollection(ada);
			const [a, b, c] = [
				await createQuestion(app, ada, collection.id),
				await createQuestion(app, ada, collection.id),
				await createQuestion(app, ada, collection.id),
			];
			const res = await request(app)
				.put(`/api/collections/${collection.id}/questions/order`)
				.set("Cookie", ada.cookie)
				.send({ questionIds: [c.id, a.id.toUpperCase(), b.id] })
				.expect(200);
			const reordered = questionListResponseSchema.parse(res.body).questions;
			expect(reordered.map(({ id, position }) => [id, position])).toEqual([
				[c.id, 0],
				[a.id, 1],
				[b.id, 2],
			]);
			expect(await list(ada, collection.id)).toEqual(reordered);
		});

		it("answers 409 for a missing, extra or stale id and 400 for a duplicate, moving nothing", async () => {
			const collection = await newCollection(ada);
			const a = await createQuestion(app, ada, collection.id);
			const b = await createQuestion(app, ada, collection.id);
			const deleted = await createQuestion(app, ada, collection.id);
			await request(app).delete(`/api/collections/${collection.id}/questions/${deleted.id}`).set("Cookie", ada.cookie).set(json).expect(204);
			const before = await snapshot();
			const send = (questionIds: string[]) =>
				request(app).put(`/api/collections/${collection.id}/questions/order`).set("Cookie", ada.cookie).send({ questionIds });

			for (const ids of [[b.id], [b.id, a.id, randomUUID()], [b.id, deleted.id], [b.id, a.id, deleted.id], []]) {
				const res = await send(ids);
				expect(res.status, JSON.stringify(ids)).toBe(409);
				expect(res.body).toEqual({ error: QUESTIONS_CHANGED });
			}
			const duplicate = await send([a.id, a.id]);
			expect(duplicate.status).toBe(400);
			expect(duplicate.body).toEqual({ error: "Each question can appear only once." });
			expect(await snapshot()).toEqual(before);
		});

		it("still reorders answered questions", async () => {
			const collection = await newCollection(ada);
			const a = await createQuestion(app, ada, collection.id);
			const b = await createQuestion(app, ada, collection.id);
			const { sessionId, participantId } = await sessionFor(ada, collection.id);
			await insertPinnedResponse(postgres.db, {
				sessionId,
				collectionId: collection.id,
				participantId,
				questionId: a.id,
				answer: {},
			});
			const res = await request(app)
				.put(`/api/collections/${collection.id}/questions/order`)
				.set("Cookie", ada.cookie)
				.send({ questionIds: [b.id, a.id] })
				.expect(200);
			expect(questionListResponseSchema.parse(res.body).questions.map(({ id, hasResponses }) => [id, hasResponses])).toEqual([
				[b.id, false],
				[a.id, true],
			]);
		});
	});

	it("gives 20 concurrent creates positions 0 to 19, each exactly once", async () => {
		const collection = await newCollection(ada);
		const created = await Promise.all(
			Array.from({ length: 20 }, (_, index) => createQuestion(app, ada, collection.id, mcqInput(`Q${index}`))),
		);
		expect(created.map(({ position }) => position).sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i));
		const stored = await storedPositions(collection.id);
		expect(stored.map(({ position }) => position)).toEqual(Array.from({ length: 20 }, (_, i) => i));
	});

	it("holds the cap of 200 questions under concurrent creates", async () => {
		const collection = await newCollection(ada);
		const content = { options: [{ id: randomUUID(), text: "A", correct: true }, { id: randomUUID(), text: "B", correct: false }] };
		await postgres.db.insert(questions).values(
			Array.from({ length: MAX_QUESTIONS_PER_COLLECTION - 3 }, (_, position) => ({
				collectionId: collection.id,
				type: "io.github.m-messer.engageed.mcq",
				position,
				prompt: "Filler",
				content,
			})),
		);
		const results = await Promise.all(
			Array.from({ length: 8 }, () =>
				request(app).post(`/api/collections/${collection.id}/questions`).set("Cookie", ada.cookie).send(mcqInput()),
			),
		);
		expect(results.filter(({ status }) => status === 201)).toHaveLength(3);
		const refused = results.filter(({ status }) => status === 409);
		expect(refused).toHaveLength(5);
		for (const res of refused) {
			expect(res.body).toEqual({ error: QUESTION_LIMIT_REACHED });
		}
		const stored = await storedPositions(collection.id);
		expect(stored.map(({ position }) => position)).toEqual(
			Array.from({ length: MAX_QUESTIONS_PER_COLLECTION }, (_, i) => i),
		);
	});

	it("does not count hidden questions toward the cap, and positions a new question after the visible ones", async () => {
		const collection = await newCollection(ada);
		const visible = await createQuestion(app, ada, collection.id);
		const content = { options: [{ id: randomUUID(), text: "A", correct: true }, { id: randomUUID(), text: "B", correct: false }] };
		await postgres.db.insert(questions).values(
			Array.from({ length: MAX_QUESTIONS_PER_COLLECTION }, (_, index) => ({
				collectionId: collection.id,
				type: "io.github.m-messer.engageed.mcq",
				position: index + 1,
				prompt: "Hidden",
				content,
				deletedAt: databaseNow(),
			})),
		);

		const added = await createQuestion(app, ada, collection.id, mcqInput("Fits"));

		expect(added.position).toBe(1);
		expect((await list(ada, collection.id)).map(({ id }) => id)).toEqual([visible.id, added.id]);
	});

	describe("once a question has been answered or opened", () => {
		// Since F10 (ADR-010) responses no longer lock a question; a pinned one is hidden rather than deleted.
		it("takes an edit of an answered question, reporting hasResponses, and hides it on delete", async () => {
			const collection = await newCollection(ada);
			const question = await createQuestion(app, ada, collection.id);
			const { sessionId, participantId } = await sessionFor(ada, collection.id);
			await insertPinnedResponse(postgres.db, {
				sessionId,
				collectionId: collection.id,
				participantId,
				questionId: question.id,
				answer: {},
			});
			const path = `/api/collections/${collection.id}/questions/${question.id}`;
			const got = await request(app).get(path).set("Cookie", ada.cookie).expect(200);
			expect(got.body.question.hasResponses).toBe(true);

			const edit = await request(app).put(path).set("Cookie", ada.cookie).send(mcqInput("Changed")).expect(200);
			expect(questionResponseSchema.parse(edit.body).question).toMatchObject({ prompt: "Changed", hasResponses: true });
			await request(app).delete(path).set("Cookie", ada.cookie).set(json).expect(204);
			expect(await list(ada, collection.id)).toEqual([]);
			const stored = await postgres.db
				.select({ prompt: questions.prompt, deleted_at: questions.deletedAt })
				.from(questions)
				.where(eq(questions.id, question.id));
			expect(stored).toEqual([{ prompt: "Changed", deleted_at: expect.any(Date) }]);
		});

		it.each(["PUT", "DELETE"])("makes a %s wait for a response being inserted concurrently, then takes it", async (method) => {
			const collection = await newCollection(ada);
			const question = await createQuestion(app, ada, collection.id);
			const { sessionId, participantId } = await sessionFor(ada, collection.id);
			const path = `/api/collections/${collection.id}/questions/${question.id}`;

			const client = await postgres.db.$client.connect();
			const clientDb = drizzle(client, { schema });
			try {
				// Held open across the request below, so it cannot be a db.transaction callback.
				await clientDb.execute(sql`begin`);
				await insertPinnedResponse(clientDb, {
					sessionId,
					collectionId: collection.id,
					participantId,
					questionId: question.id,
					answer: {},
				});
				let settled = false;
				const pending = (
					method === "PUT"
						? request(app).put(path).set("Cookie", ada.cookie).send(mcqInput("Raced"))
						: request(app).delete(path).set("Cookie", ada.cookie).set(json)
				).then((res) => {
					settled = true;
					return res;
				});
				await new Promise((resolve) => setTimeout(resolve, 300));
				expect(settled, "the write should wait for the uncommitted response").toBe(false);
				await clientDb.execute(sql`commit`);

				const res = await pending;
				expect(res.status).toBe(method === "PUT" ? 200 : 204);
				if (method === "PUT") {
					expect(questionResponseSchema.parse(res.body).question).toMatchObject({ prompt: "Raced", hasResponses: true });
				}
			} finally {
				client.release();
			}
			// The response went in first, so the delete hides the question rather than removing it.
			const stored = await postgres.db
				.select({ prompt: questions.prompt, hidden: isNotNull(questions.deletedAt) })
				.from(questions)
				.where(eq(questions.id, question.id));
			expect(stored).toEqual([method === "PUT" ? { prompt: "Raced", hidden: false } : { prompt: question.prompt, hidden: true }]);
		});

		it("reports inUse only while the question is on screen in a live session", async () => {
			const collection = await newCollection(ada);
			const question = await createQuestion(app, ada, collection.id);
			const other = await createQuestion(app, ada, collection.id, mcqInput("Other?"));
			expect(question.inUse).toBe(false);
			const { sessionId } = await sessionFor(ada, collection.id);
			await postgres.db.update(sessions).set({ currentQuestionId: question.id }).where(eq(sessions.id, sessionId));
			const path = `/api/collections/${collection.id}/questions/${question.id}`;

			const got = await request(app).get(path).set("Cookie", ada.cookie).expect(200);
			expect(questionResponseSchema.parse(got.body).question.inUse).toBe(true);
			expect((await list(ada, collection.id)).map(({ id, inUse }) => [id, inUse])).toEqual([
				[question.id, true],
				[other.id, false],
			]);

			await postgres.db
				.update(sessions)
				.set({ status: "ended", endedAt: databaseNow(), currentQuestionId: null })
				.where(eq(sessions.id, sessionId));
			const after = await request(app).get(path).set("Cookie", ada.cookie).expect(200);
			expect(questionResponseSchema.parse(after.body).question.inUse).toBe(false);
		});

		it("refuses edits and deletes of a session's current question, with nothing changed", async () => {
			const collection = await newCollection(ada);
			const question = await createQuestion(app, ada, collection.id);
			const { sessionId } = await sessionFor(ada, collection.id);
			await postgres.db.update(sessions).set({ currentQuestionId: question.id }).where(eq(sessions.id, sessionId));
			const path = `/api/collections/${collection.id}/questions/${question.id}`;
			const before = await snapshot();

			const edit = await request(app).put(path).set("Cookie", ada.cookie).send(mcqInput("Changed")).expect(409);
			expect(edit.body).toEqual({ error: QUESTION_OPEN_NO_EDIT });
			const remove = await request(app).delete(path).set("Cookie", ada.cookie).set(json).expect(409);
			expect(remove.body).toEqual({ error: QUESTION_OPEN_NO_DELETE });
			expect(await snapshot()).toEqual(before);

			// Closed again (as F6 must do), it can be edited and deleted.
			await postgres.db.update(sessions).set({ currentQuestionId: null }).where(eq(sessions.id, sessionId));
			await request(app).put(path).set("Cookie", ada.cookie).send(mcqInput("Changed")).expect(200);
			await request(app).delete(path).set("Cookie", ada.cookie).set(json).expect(204);
		});
	});

	it("answers 500 for a stored row whose content does not parse, logging the id but not the content", async () => {
		const collection = await newCollection(ada);
		const good = await createQuestion(app, ada, collection.id);
		const [corrupt] = await postgres.db
			.insert(questions)
			.values({
				collectionId: collection.id,
				type: "io.github.m-messer.engageed.mcq",
				position: 1,
				prompt: "Corrupt",
				content: { options: [{ text: "SECRET-CONTENT", correct: "yes" }] },
			})
			.returning({ id: questions.id });
		const corruptId = corrupt.id;
		logged.length = 0;

		for (const path of [
			`/api/collections/${collection.id}/questions/${corruptId}`,
			`/api/collections/${collection.id}/questions`,
		]) {
			const res = await request(app).get(path).set("Cookie", ada.cookie);
			expect(res.status, path).toBe(500);
			expect(res.body).toEqual({ error: "Internal server error" });
			expect(res.text).not.toContain("SECRET-CONTENT");
		}
		const edit = await request(app)
			.put(`/api/collections/${collection.id}/questions/${corruptId}`)
			.set("Cookie", ada.cookie)
			.send(mcqInput());
		expect(edit.status).toBe(500);

		expect(logged.length).toBeGreaterThanOrEqual(3);
		expect(logged.join("\n")).toContain(corruptId);
		expect(logged.join("\n")).toContain("StoredQuestionInvalidError");
		expect(logged.join("\n")).not.toContain("SECRET-CONTENT");
		// The good question is still readable on its own.
		await request(app).get(`/api/collections/${collection.id}/questions/${good.id}`).set("Cookie", ada.cookie).expect(200);
	});

	// ADR-015: a question whose type no installed plugin has is listed and
	// read with its stored content, so its instructor can still see it; it is
	// never a 500 (F14, criterion A5).
	it("lists and reads a stored question whose type is not installed, with its stored content", async () => {
		const collection = await newCollection(ada);
		const good = await createQuestion(app, ada, collection.id);
		const [future] = await postgres.db
			.insert(questions)
			.values({ collectionId: collection.id, type: "hologram", position: 1, prompt: "Future", content: { beams: 3 } })
			.returning({ id: questions.id });

		const listed = await request(app).get(`/api/collections/${collection.id}/questions`).set("Cookie", ada.cookie);
		expect(listed.status, listed.text).toBe(200);
		expect(listed.body.questions.map((question: { id: string }) => question.id)).toEqual([good.id, future.id]);
		expect(listed.body.questions[1]).toMatchObject({ id: future.id, type: "hologram", prompt: "Future", content: { beams: 3 } });

		const read = await request(app).get(`/api/collections/${collection.id}/questions/${future.id}`).set("Cookie", ada.cookie);
		expect(read.status, read.text).toBe(200);
		expect(read.body.question).toMatchObject({ id: future.id, type: "hologram", prompt: "Future", content: { beams: 3 } });
	});
});
