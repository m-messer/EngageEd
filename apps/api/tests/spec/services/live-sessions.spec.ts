import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { JOIN_CODE_ALPHABET, JOIN_CODE_LENGTH, sessionSchema } from "@engageed/shared";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { shortManifest, shortPlugin } from "@engageed/plugin-sdk/testing";
import {
	collections,
	databaseNow,
	questions,
	questionVersions,
	schema,
	sessionQuestions,
	sessions,
	touchUpdatedAt,
	users,
} from "@engageed/db";
import { CollectionNotFoundError } from "../../../src/services/collections";
import { DependencyUnavailableError } from "../../../src/services/errors";
import {
	CollectionHasNoQuestionsError,
	createLiveSessionStore,
	JOIN_CODE_ATTEMPTS,
	newJoinCode,
	NoClosedQuestionError,
	NoOpenQuestionError,
	QaSlotStaysOpenError,
	QuestionNotFoundError,
	SessionEndedError,
	SessionNotFoundError,
} from "../../../src/services/live-sessions";
import * as liveSessionsModule from "../../../src/services/live-sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: creates and drops a throwaway database. The REST
// behaviour is in tests/spec/acceptance/live-sessions*.spec.ts; these check
// what the routes cannot show.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe("newJoinCode", () => {
	it("draws JOIN_CODE_LENGTH characters of JOIN_CODE_ALPHABET, every one of them over many draws", () => {
		const seen = new Set<string>();
		for (let i = 0; i < 2000; i++) {
			const code = newJoinCode();
			expect(code).toHaveLength(JOIN_CODE_LENGTH);
			for (const character of code) {
				expect(JOIN_CODE_ALPHABET).toContain(character);
				seen.add(character);
			}
		}
		expect(seen.size).toBe(JOIN_CODE_ALPHABET.length);
	});
});

describe("createLiveSessionStore when Postgres is unreachable", () => {
	it("throws DependencyUnavailableError from every method", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const store = createLiveSessionStore(postgres.db);
		const owner = randomUUID();
		const id = randomUUID();
		try {
			for (const attempt of [
				() => store.start(owner, id),
				() => store.get(owner, id),
				() => store.setCurrentQuestion(owner, id, randomUUID()),
				() => store.setCurrentQuestion(owner, id, null),
				() => store.closeQuestion(owner, id, randomUUID()),
				() => store.setAnswerRevealed(owner, id, randomUUID(), true),
				() => store.end(owner, id),
			]) {
				const error = await attempt().catch((failure: unknown) => failure);
				expect(error).toBeInstanceOf(DependencyUnavailableError);
			}
		} finally {
			await postgres.close();
		}
	});
});

describe("createLiveSessionStore without an owner", () => {
	it("refuses an empty owner id before touching the database", async () => {
		const store = createLiveSessionStore({} as never);

		await expect(store.start("", randomUUID())).rejects.toThrow(/owner id is required/);
		await expect(store.get("", randomUUID())).rejects.toThrow(/owner id is required/);
		await expect(store.setCurrentQuestion("", randomUUID(), null)).rejects.toThrow(/owner id is required/);
		await expect(store.closeQuestion("", randomUUID(), randomUUID())).rejects.toThrow(/owner id is required/);
		await expect(store.setAnswerRevealed("", randomUUID(), randomUUID(), true)).rejects.toThrow(/owner id is required/);
		await expect(store.end("", randomUUID())).rejects.toThrow(/owner id is required/);
	});
});

describe.skipIf(!reachable && !servicesRequired)("createLiveSessionStore against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let ada: string;
	let bob: string;

	const user = async (name: string) =>
		(
			await postgres.db
				.insert(users)
				.values({ oidcIssuer: "https://idp.example.test", oidcSubject: name, email: `${name}@example.org`, displayName: name })
				.returning({ id: users.id })
		)[0].id;
	const collection = async (ownerId: string, questionCount = 1) => {
		const [{ id }] = await postgres.db
			.insert(collections)
			.values({ ownerId, title: "Week 6" })
			.returning({ id: collections.id });
		const questionIds: string[] = [];
		for (let position = 0; position < questionCount; position++) {
			const [row] = await postgres.db
				.insert(questions)
				.values({ collectionId: id, type: "io.github.m-messer.engageed.mcq", position, prompt: "Q", content: {} })
				.returning({ id: questions.id });
			questionIds.push(row.id);
		}
		return { id, questions: questionIds };
	};
	const endDirectly = (sessionId: string) =>
		postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, sessionId));

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		// Everything else belongs to an instructor and goes with them.
		await postgres.db.delete(users);
		ada = await user("ada");
		bob = await user("bob");
	});

	describe("start", () => {
		it("creates a live session that reads back as the contract's session", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id } = await collection(ada);

			const { session, created } = await store.start(ada, id);

			expect(created).toBe(true);
			expect(sessionSchema.strict().parse(session)).toMatchObject({ collectionId: id, status: "live", collectionTitle: "Week 6" });
			expect(await store.get(ada, session.id)).toEqual(session);
		});

		it("returns the live session, not a new one, when there is one", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id } = await collection(ada);
			const first = await store.start(ada, id);

			expect(await store.start(ada, id)).toEqual({ session: first.session, created: false });
		});

		it(`gives up with an error after ${JOIN_CODE_ATTEMPTS} codes that are all taken`, async () => {
			const held = await collection(ada);
			await postgres.db
				.insert(sessions)
				.values({ ownerId: ada, collectionId: held.id, joinCode: "TAKEN2", status: "live", startedAt: databaseNow() });
			let draws = 0;
			const store = createLiveSessionStore(postgres.db, {
				newJoinCode: () => {
					draws++;
					return "TAKEN2";
				},
			});
			const { id } = await collection(ada);

			await expect(store.start(ada, id)).rejects.toThrow(/join code/);
			expect(draws).toBe(JOIN_CODE_ATTEMPTS);
			expect(await postgres.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.collectionId, id))).toEqual([]);
		});

		it("throws CollectionNotFoundError for another owner's, a missing and a malformed collection", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id } = await collection(bob);

			for (const collectionId of [id, randomUUID(), "abc"]) {
				await expect(store.start(ada, collectionId)).rejects.toBeInstanceOf(CollectionNotFoundError);
			}
			expect(await postgres.db.select({ id: sessions.id }).from(sessions)).toEqual([]);
		});

		it("throws CollectionHasNoQuestionsError for a collection without questions", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id } = await collection(ada, 0);

			await expect(store.start(ada, id)).rejects.toBeInstanceOf(CollectionHasNoQuestionsError);
		});

		it("starts a new session when the live one it collided with ends before it can be read", async () => {
			const { id } = await collection(ada);
			const { session: first } = await createLiveSessionStore(postgres.db).start(ada, id);
			// The start's first transaction is its insert, which collides with the
			// live session; that session ends straight after, before the start reads it.
			let inserts = 0;
			const db = new Proxy(postgres.db, {
				get(target, property, receiver) {
					if (property !== "transaction") {
						return Reflect.get(target, property, receiver);
					}
					return async (...args: Parameters<typeof target.transaction>) => {
						const result = await target.transaction(...args);
						if (++inserts === 1) {
							await endDirectly(first.id);
						}
						return result;
					};
				},
			});

			const { session, created } = await createLiveSessionStore(db).start(ada, id);

			expect(created).toBe(true);
			expect(session.id).not.toBe(first.id);
			expect(session.status).toBe("live");
			// The collision, then the insert that went round again.
			expect(inserts).toBe(2);
		});

		it("throws CollectionNotFoundError when the collection is deleted while the start waits on it", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id } = await collection(ada);
			const deleting = await postgres.db.$client.connect();
			const deletingDb = drizzle(deleting, { schema });
			try {
				// Held open across the start below, so it cannot be a db.transaction callback.
				await deletingDb.execute(sql`begin`);
				await deletingDb.delete(collections).where(eq(collections.id, id));
				// Expect at once: it can reject before the commit below resolves.
				const starting = expect(store.start(ada, id)).rejects.toBeInstanceOf(CollectionNotFoundError);
				// Let the start reach the collection row the delete holds.
				await new Promise((resolve) => setTimeout(resolve, 200));
				await deletingDb.execute(sql`commit`);

				await starting;
			} finally {
				deleting.release();
			}
		});
	});

	describe("setCurrentQuestion", () => {
		it("throws QuestionNotFoundError for another collection's question, SessionEndedError once ended, SessionNotFoundError for another owner", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const other = await collection(ada);
			const { session } = await store.start(ada, id);

			await expect(store.setCurrentQuestion(ada, session.id, other.questions[0])).rejects.toBeInstanceOf(QuestionNotFoundError);
			await expect(store.setCurrentQuestion(bob, session.id, q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			await expect(store.setCurrentQuestion(ada, "abc", q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			expect((await store.setCurrentQuestion(ada, session.id, q1)).currentQuestionId).toBe(q1);
			await store.end(ada, session.id);
			await expect(store.setCurrentQuestion(ada, session.id, null)).rejects.toBeInstanceOf(SessionEndedError);
		});
	});

	describe("closeQuestion", () => {
		const flags = async (sessionId: string) =>
			(
				await postgres.db
					.select({ currentQuestionId: sessions.currentQuestionId, questionClosed: sessions.questionClosed, answerRevealed: sessions.answerRevealed })
					.from(sessions)
					.where(eq(sessions.id, sessionId))
			)[0];

		it("closes the open question and keeps it on screen, not revealed, moving updatedAt", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);
			const opened = await store.setCurrentQuestion(ada, session.id, q1);

			const closed = await store.closeQuestion(ada, session.id, q1);

			expect(sessionSchema.strict().parse(closed)).toEqual({
				...opened,
				questionPhase: "closed",
				answerRevealed: false,
				updatedAt: closed.updatedAt,
			});
			expect(closed.updatedAt > opened.updatedAt).toBe(true);
			expect(await store.get(ada, session.id)).toEqual(closed);
			expect(await flags(session.id)).toEqual({ currentQuestionId: q1, questionClosed: true, answerRevealed: false });
		});

		it("throws NoOpenQuestionError with nothing on screen or the question already closed, changing nothing", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);

			await expect(store.closeQuestion(ada, session.id, q1)).rejects.toBeInstanceOf(NoOpenQuestionError);
			await store.setCurrentQuestion(ada, session.id, q1);
			const closed = await store.closeQuestion(ada, session.id, q1);
			await expect(store.closeQuestion(ada, session.id, q1)).rejects.toBeInstanceOf(NoOpenQuestionError);
			expect(await store.get(ada, session.id)).toEqual(closed);
		});

		it("throws NoOpenQuestionError for a question that is not the one on screen, leaving the open one open", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1, q2] } = await collection(ada, 2);
			const { session } = await store.start(ada, id);
			await store.setCurrentQuestion(ada, session.id, q1);
			await store.closeQuestion(ada, session.id, q1);
			const opened = await store.setCurrentQuestion(ada, session.id, q2);

			await expect(store.closeQuestion(ada, session.id, q1)).rejects.toBeInstanceOf(NoOpenQuestionError);
			await expect(store.closeQuestion(ada, session.id, randomUUID())).rejects.toBeInstanceOf(NoOpenQuestionError);
			await expect(store.closeQuestion(bob, session.id, q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			expect(await store.get(ada, session.id)).toEqual(opened);
			expect(await flags(session.id)).toEqual({ currentQuestionId: q2, questionClosed: false, answerRevealed: false });
			expect(await store.closeQuestion(ada, session.id, q2)).toMatchObject({ currentQuestionId: q2, questionPhase: "closed" });
		});

		it("throws SessionEndedError once ended, and SessionNotFoundError for another owner, an unknown or a malformed id, whatever the state", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);

			await expect(store.closeQuestion(bob, session.id, q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			await store.setCurrentQuestion(ada, session.id, q1);
			await expect(store.closeQuestion(bob, session.id, q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			await expect(store.closeQuestion(ada, randomUUID(), q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			await expect(store.closeQuestion(ada, "abc", q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			await store.end(ada, session.id);
			await expect(store.closeQuestion(ada, session.id, q1)).rejects.toBeInstanceOf(SessionEndedError);
			await expect(store.closeQuestion(bob, session.id, q1)).rejects.toBeInstanceOf(SessionNotFoundError);
		});

		it("is cleared, with the reveal, by opening a question, by clearing the screen and by ending", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1, q2] } = await collection(ada, 2);
			const { session } = await store.start(ada, id);
			const reveal = () =>
				postgres.db
					.update(sessions)
					.set({ answerRevealed: true, updatedAt: touchUpdatedAt(sessions) })
					.where(eq(sessions.id, session.id));

			await store.setCurrentQuestion(ada, session.id, q1);
			await store.closeQuestion(ada, session.id, q1);
			await reveal();
			expect(await store.setCurrentQuestion(ada, session.id, q1)).toMatchObject({ questionPhase: "open", answerRevealed: false });
			await store.closeQuestion(ada, session.id, q1);
			await reveal();
			expect((await store.get(ada, session.id))?.answerRevealed).toBe(true);
			expect(await store.setCurrentQuestion(ada, session.id, q2)).toMatchObject({ currentQuestionId: q2, questionPhase: "open", answerRevealed: false });
			await store.closeQuestion(ada, session.id, q2);
			await reveal();
			expect(await store.setCurrentQuestion(ada, session.id, null)).toMatchObject({ currentQuestionId: null, questionPhase: null, answerRevealed: false });
			expect(await flags(session.id)).toEqual({ currentQuestionId: null, questionClosed: false, answerRevealed: false });
			await store.setCurrentQuestion(ada, session.id, q1);
			await store.closeQuestion(ada, session.id, q1);
			await reveal();
			expect(await store.end(ada, session.id)).toMatchObject({ status: "ended", currentQuestionId: null, questionPhase: null, answerRevealed: false });
			expect(await flags(session.id)).toEqual({ currentQuestionId: null, questionClosed: false, answerRevealed: false });
		});
	});

	describe("closeQuestion revealing on close (ADR-011)", () => {
		const setRevealOnClose = (questionId: string, revealOnClose: boolean) =>
			postgres.db.update(questions).set({ revealOnClose, updatedAt: touchUpdatedAt(questions) }).where(eq(questions.id, questionId));

		it("reveals the answer at once when the question's head has revealOnClose set, and not otherwise", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1, q2] } = await collection(ada, 2);
			await setRevealOnClose(q1, true);
			const { session } = await store.start(ada, id);

			await store.setCurrentQuestion(ada, session.id, q1);
			expect(await store.closeQuestion(ada, session.id, q1)).toMatchObject({ questionPhase: "closed", answerRevealed: true });
			await store.setCurrentQuestion(ada, session.id, q2);
			expect(await store.closeQuestion(ada, session.id, q2)).toMatchObject({ questionPhase: "closed", answerRevealed: false });
		});
	});

	describe("setAnswerRevealed", () => {
		it("reveals and hides the answer of the closed question, moving updatedAt every time, and answers the same session when called again", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);
			await store.setCurrentQuestion(ada, session.id, q1);
			const closed = await store.closeQuestion(ada, session.id, q1);

			const revealed = await store.setAnswerRevealed(ada, session.id, q1, true);
			expect(sessionSchema.strict().parse(revealed)).toEqual({ ...closed, answerRevealed: true, updatedAt: revealed.updatedAt });
			expect(revealed.updatedAt > closed.updatedAt).toBe(true);
			expect(await store.get(ada, session.id)).toEqual(revealed);
			const again = await store.setAnswerRevealed(ada, session.id, q1, true);
			expect(again).toEqual({ ...revealed, updatedAt: again.updatedAt });
			const hidden = await store.setAnswerRevealed(ada, session.id, q1, false);
			expect(hidden).toEqual({ ...closed, updatedAt: hidden.updatedAt });
			expect(hidden.updatedAt > again.updatedAt).toBe(true);
			expect(await store.setAnswerRevealed(ada, session.id, q1, false)).toMatchObject({ questionPhase: "closed", answerRevealed: false });
		});

		it("throws NoClosedQuestionError with nothing on screen or the question open, changing nothing", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);

			for (const revealed of [true, false]) {
				await expect(store.setAnswerRevealed(ada, session.id, q1, revealed)).rejects.toBeInstanceOf(NoClosedQuestionError);
			}
			const opened = await store.setCurrentQuestion(ada, session.id, q1);
			for (const revealed of [true, false]) {
				await expect(store.setAnswerRevealed(ada, session.id, q1, revealed)).rejects.toBeInstanceOf(NoClosedQuestionError);
			}
			expect(await store.get(ada, session.id)).toEqual(opened);
		});

		it("throws NoClosedQuestionError for a question that is not the one on screen, leaving the closed one hidden", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1, q2] } = await collection(ada, 2);
			const { session } = await store.start(ada, id);
			await store.setCurrentQuestion(ada, session.id, q1);
			await store.closeQuestion(ada, session.id, q1);
			await store.setCurrentQuestion(ada, session.id, q2);
			const closed = await store.closeQuestion(ada, session.id, q2);

			await expect(store.setAnswerRevealed(ada, session.id, q1, true)).rejects.toBeInstanceOf(NoClosedQuestionError);
			await expect(store.setAnswerRevealed(ada, session.id, randomUUID(), true)).rejects.toBeInstanceOf(NoClosedQuestionError);
			await expect(store.setAnswerRevealed(bob, session.id, q1, true)).rejects.toBeInstanceOf(SessionNotFoundError);
			expect(await store.get(ada, session.id)).toEqual(closed);
			expect(await store.setAnswerRevealed(ada, session.id, q2, true)).toMatchObject({ currentQuestionId: q2, answerRevealed: true });
		});

		it("throws SessionEndedError once ended, and SessionNotFoundError for another owner, an unknown or a malformed id, whatever the state", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);

			await expect(store.setAnswerRevealed(bob, session.id, q1, true)).rejects.toBeInstanceOf(SessionNotFoundError);
			await store.setCurrentQuestion(ada, session.id, q1);
			await expect(store.setAnswerRevealed(bob, session.id, q1, true)).rejects.toBeInstanceOf(SessionNotFoundError);
			await store.closeQuestion(ada, session.id, q1);
			await expect(store.setAnswerRevealed(bob, session.id, q1, true)).rejects.toBeInstanceOf(SessionNotFoundError);
			await expect(store.setAnswerRevealed(ada, randomUUID(), q1, true)).rejects.toBeInstanceOf(SessionNotFoundError);
			await expect(store.setAnswerRevealed(ada, "abc", q1, true)).rejects.toBeInstanceOf(SessionNotFoundError);
			await store.end(ada, session.id);
			await expect(store.setAnswerRevealed(ada, session.id, q1, false)).rejects.toBeInstanceOf(SessionEndedError);
			await expect(store.setAnswerRevealed(bob, session.id, q1, false)).rejects.toBeInstanceOf(SessionNotFoundError);
		});
	});

	describe("setCurrentQuestion pinning a version (ADR-010)", () => {
		const versions = (questionId: string) =>
			postgres.db
				.select({ id: questionVersions.id, number: questionVersions.number, prompt: questionVersions.prompt })
				.from(questionVersions)
				.where(eq(questionVersions.questionId, questionId))
				.orderBy(asc(questionVersions.number));
		const pins = (sessionId: string) =>
			postgres.db
				.select({ question_id: sessionQuestions.questionId, question_version_id: sessionQuestions.questionVersionId })
				.from(sessionQuestions)
				.where(eq(sessionQuestions.sessionId, sessionId));

		it("pins version 1 on the first open, and a close and a reopen of the unchanged question keep it", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1, q2] } = await collection(ada, 2);
			const { session } = await store.start(ada, id);

			await store.setCurrentQuestion(ada, session.id, q1);
			const [first] = await versions(q1);
			await store.setCurrentQuestion(ada, session.id, null);
			await store.setCurrentQuestion(ada, session.id, q2);
			await store.setCurrentQuestion(ada, session.id, q1);

			expect(first).toMatchObject({ number: 1, prompt: "Q" });
			expect(await versions(q1)).toEqual([first]);
			expect(await pins(session.id)).toHaveLength(2);
			expect(await pins(session.id)).toContainEqual({ question_id: q1, question_version_id: first.id });
		});

		// Reordering writes each moved question's position and moves its
		// updated_at, as the question store's reorder does; the text stays the same.
		const swapPositions = (first: string, second: string) =>
			postgres.db.transaction(async (transaction) => {
				const positionOf = async (questionId: string) => {
					const [row] = await transaction
						.select({ position: questions.position })
						.from(questions)
						.where(eq(questions.id, questionId));
					return row.position;
				};
				const [firstPosition, secondPosition] = [await positionOf(first), await positionOf(second)];
				for (const [questionId, position] of [
					[first, secondPosition],
					[second, firstPosition],
				] as const) {
					await transaction
						.update(questions)
						.set({ position, updatedAt: touchUpdatedAt(questions) })
						.where(eq(questions.id, questionId));
				}
			});

		it("makes no new version for a later session when the collection was only reordered (ADR-010)", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1, q2] } = await collection(ada, 2);
			const { session: first } = await store.start(ada, id);
			await store.setCurrentQuestion(ada, first.id, q1);
			await store.end(ada, first.id);
			const [version] = await versions(q1);

			await swapPositions(q1, q2);
			const { session: second } = await store.start(ada, id);
			await store.setCurrentQuestion(ada, second.id, q1);

			expect(await versions(q1)).toEqual([version]);
			expect(await pins(second.id)).toEqual([{ question_id: q1, question_version_id: version.id }]);
		});

		it("keeps the pin on a reopen when the collection was only reordered since the open (ADR-010)", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1, q2] } = await collection(ada, 2);
			const { session } = await store.start(ada, id);
			await store.setCurrentQuestion(ada, session.id, q1);
			await store.setCurrentQuestion(ada, session.id, q2);
			const [version] = await versions(q1);

			await swapPositions(q1, q2);
			await store.setCurrentQuestion(ada, session.id, q1);

			expect(await versions(q1)).toEqual([version]);
			expect(await pins(session.id)).toContainEqual({ question_id: q1, question_version_id: version.id });
		});

		it("makes no version and no pin when the open is refused", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const other = await collection(ada);
			const { session } = await store.start(ada, id);

			await expect(store.setCurrentQuestion(ada, session.id, other.questions[0])).rejects.toBeInstanceOf(QuestionNotFoundError);
			await expect(store.setCurrentQuestion(bob, session.id, q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			await store.end(ada, session.id);
			await expect(store.setCurrentQuestion(ada, session.id, q1)).rejects.toBeInstanceOf(SessionEndedError);

			expect(await versions(q1)).toEqual([]);
			expect(await versions(other.questions[0])).toEqual([]);
			expect(await pins(session.id)).toEqual([]);
		});

		it("gives questions opened at once in one session each an order of its own, in the order the opens took turns", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: questionIds } = await collection(ada, 8);
			const { session } = await store.start(ada, id);

			await Promise.all(questionIds.map((questionId) => store.setCurrentQuestion(ada, session.id, questionId)));

			const stored = await postgres.db
				.select({ questionId: sessionQuestions.questionId, shownSequence: sessionQuestions.shownSequence })
				.from(sessionQuestions)
				.where(eq(sessionQuestions.sessionId, session.id))
				.orderBy(asc(sessionQuestions.shownSequence));
			expect(stored.map((pin) => pin.shownSequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
			// The last open to take its turn is the one left on screen.
			const [{ currentQuestionId }] = await postgres.db
				.select({ currentQuestionId: sessions.currentQuestionId })
				.from(sessions)
				.where(eq(sessions.id, session.id));
			expect(stored[stored.length - 1].questionId).toBe(currentQuestionId);
		});

		it("waits for an uncommitted edit of the question, then snapshots the edited text", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);
			const editing = await postgres.db.$client.connect();
			const editingDb = drizzle(editing, { schema });
			try {
				// Held open across the open below, so it cannot be a db.transaction callback.
				await editingDb.execute(sql`begin`);
				await editingDb.update(questions).set({ prompt: "Edited", updatedAt: databaseNow() }).where(eq(questions.id, q1));
				const opening = store.setCurrentQuestion(ada, session.id, q1);
				await new Promise((resolve) => setTimeout(resolve, 200));
				expect(await versions(q1)).toEqual([]);
				await editingDb.execute(sql`commit`);

				await opening;
				expect(await versions(q1)).toMatchObject([{ number: 1, prompt: "Edited" }]);
			} finally {
				editing.release();
			}
		});
	});

	describe("setCurrentQuestion racing a question delete", () => {
		it("throws QuestionNotFoundError when the question is deleted while the update waits on it, and changes nothing", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);
			const deleting = await postgres.db.$client.connect();
			const deletingDb = drizzle(deleting, { schema });
			try {
				// Held open across the open below, so it cannot be a db.transaction callback.
				await deletingDb.execute(sql`begin`);
				await deletingDb.delete(questions).where(eq(questions.id, q1));
				// Expect at once: it can reject before the commit below resolves.
				const opening = expect(store.setCurrentQuestion(ada, session.id, q1)).rejects.toBeInstanceOf(QuestionNotFoundError);
				// Let the update reach the question row the delete holds.
				await new Promise((resolve) => setTimeout(resolve, 200));
				await deletingDb.execute(sql`commit`);

				await opening;
				expect(
					await postgres.db
						.select({ current_question_id: sessions.currentQuestionId })
						.from(sessions)
						.where(eq(sessions.id, session.id)),
				).toEqual([{ current_question_id: null }]);
			} finally {
				deleting.release();
			}
		});
	});

	describe("setCurrentQuestion racing a question being hidden (ADR-010)", () => {
		it("throws QuestionNotFoundError when the question is hidden while the open waits on it, and changes nothing", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);
			const hiding = await postgres.db.$client.connect();
			const hidingDb = drizzle(hiding, { schema });
			try {
				// Held open across the open below, so it cannot be a db.transaction callback.
				await hidingDb.execute(sql`begin`);
				await hidingDb.select({ id: questions.id }).from(questions).where(eq(questions.id, q1)).for("update");
				await hidingDb.update(questions).set({ deletedAt: databaseNow() }).where(eq(questions.id, q1));
				const opening = expect(store.setCurrentQuestion(ada, session.id, q1)).rejects.toBeInstanceOf(QuestionNotFoundError);
				await new Promise((resolve) => setTimeout(resolve, 200));
				await hidingDb.execute(sql`commit`);

				await opening;
				expect(
					await postgres.db
						.select({ current_question_id: sessions.currentQuestionId })
						.from(sessions)
						.where(eq(sessions.id, session.id)),
				).toEqual([{ current_question_id: null }]);
				expect(
					await postgres.db
						.select({ id: questionVersions.id })
						.from(questionVersions)
						.where(eq(questionVersions.questionId, q1)),
				).toEqual([]);
			} finally {
				hiding.release();
			}
		});
	});

	describe("end", () => {
		it("ends once and then returns the ended session unchanged; another owner gets SessionNotFoundError", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id } = await collection(ada);
			const { session } = await store.start(ada, id);

			await expect(store.end(bob, session.id)).rejects.toBeInstanceOf(SessionNotFoundError);
			const ended = await store.end(ada, session.id);
			expect(ended).toMatchObject({ status: "ended", currentQuestionId: null });
			expect(await store.end(ada, session.id)).toEqual(ended);
		});
	});

	describe("a draft session (only ever written outside the store)", () => {
		const draft = async (ownerId: string, collectionId: string) =>
			(
				await postgres.db
					.insert(sessions)
					.values({ ownerId, collectionId, joinCode: "DRAFT1", status: "draft" })
					.returning({ id: sessions.id })
			)[0].id;

		it("is a session that does not exist to get, state, setCurrentQuestion and end, which change nothing", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const sessionId = await draft(ada, id);

			expect(await store.get(ada, sessionId)).toBeUndefined();
			expect(await store.state(ada, sessionId)).toBeUndefined();
			await expect(store.setCurrentQuestion(ada, sessionId, q1)).rejects.toBeInstanceOf(SessionNotFoundError);
			await expect(store.setCurrentQuestion(ada, sessionId, null)).rejects.toBeInstanceOf(SessionNotFoundError);
			await expect(store.end(ada, sessionId)).rejects.toBeInstanceOf(SessionNotFoundError);
			expect(
				await postgres.db
					.select({ status: sessions.status, current_question_id: sessions.currentQuestionId, ended_at: sessions.endedAt })
					.from(sessions)
					.where(eq(sessions.id, sessionId)),
			).toEqual([
				{ status: "draft", current_question_id: null, ended_at: null },
			]);
		});

		it("blocks a start, which fails at once without creating or returning a session", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id } = await collection(ada);
			await draft(ada, id);
			let draws = 0;
			const counting = createLiveSessionStore(postgres.db, {
				newJoinCode: () => {
					draws++;
					return newJoinCode();
				},
			});

			await expect(counting.start(ada, id)).rejects.toThrow(/draft session/);
			expect(draws).toBe(1);
			await expect(store.start(ada, id)).rejects.toThrow(/draft session/);
			expect(
				await postgres.db.select({ status: sessions.status }).from(sessions).where(eq(sessions.collectionId, id)),
			).toEqual([{ status: "draft" }]);
		});

		it("is no longer what a sessions row defaults to: a row inserted without a status is live", async () => {
			const { id } = await collection(ada);
			const [row] = await postgres.db
				.insert(sessions)
				.values({ ownerId: ada, collectionId: id, joinCode: "DFLT12" })
				.returning({ status: sessions.status });

			expect(row.status).toBe("live");
		});
	});

	describe("updatedAt", () => {
		it("is the row's updated_at as a millisecond ISO string on every session the store returns", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const stored = async (sessionId: string) =>
				(
					await postgres.db.select({ updated_at: sessions.updatedAt }).from(sessions).where(eq(sessions.id, sessionId))
				)[0].updated_at.toISOString();

			const { session } = await store.start(ada, id);
			expect(session.updatedAt).toBe(await stored(session.id));
			const opened = await store.setCurrentQuestion(ada, session.id, q1);
			expect(opened.updatedAt).toBe(await stored(session.id));
			expect(opened.updatedAt > session.updatedAt).toBe(true);
			expect((await store.get(ada, session.id))?.updatedAt).toBe(opened.updatedAt);
			const ended = await store.end(ada, session.id);
			expect(ended.updatedAt).toBe(await stored(session.id));
			expect(ended.updatedAt > opened.updatedAt).toBe(true);
			expect((await store.end(ada, session.id)).updatedAt).toBe(ended.updatedAt);
		});
	});

	describe("state", () => {
		it("is the session's id, status and open question, for its owner only", async () => {
			const store = createLiveSessionStore(postgres.db);
			const { id, questions: [q1] } = await collection(ada);
			const { session } = await store.start(ada, id);
			const opened = await store.setCurrentQuestion(ada, session.id, q1);

			expect(await store.state(ada, session.id)).toEqual({
				sessionId: session.id,
				status: "live",
				currentQuestionId: q1,
				questionPhase: "open",
				answerRevealed: false,
				updatedAt: opened.updatedAt,
				qa: { open: false, slot: false, perMinute: 5 },
			});
			expect(await store.state(bob, session.id)).toBeUndefined();
			expect(await store.state(ada, "abc")).toBeUndefined();
		});
	});

	describe("the Q&A state of a Q&A slot (F18)", () => {
		// A type whose plugin collects audience questions, and one whose plugin does not.
		const SLOT_TYPE = shortPlugin.type;
		const OTHER_TYPE = "org.example.other";
		const registry = createServerRegistry([
			{ ...shortPlugin, shared: { ...shortPlugin.shared, audienceQuestions: true as const } },
			{ ...shortPlugin, manifest: { ...shortManifest, id: OTHER_TYPE }, type: OTHER_TYPE },
		]);
		const slotStore = () => createLiveSessionStore(postgres.db, { registry });

		/** A collection of ada's holding a slot and a question of the other type, in that order. */
		async function slotCollection() {
			const { id } = await collection(ada, 0);
			const [slot, other] = await postgres.db
				.insert(questions)
				.values([
					{ collectionId: id, type: SLOT_TYPE, position: 0, prompt: "Any questions?", content: {} },
					{ collectionId: id, type: OTHER_TYPE, position: 1, prompt: "Q", content: {} },
				])
				.returning({ id: questions.id });
			return { id, slot: slot.id, other: other.id };
		}

		/**
		 * Closes the question on screen, revealed or not, as closeQuestion and
		 * setAnswerRevealed did for a slot before F18b, when a slot still closed.
		 * The row is written through Drizzle, as it stands in a database that
		 * upgrades with a closed slot on screen.
		 */
		const closedBeforeSlotsStayedOpen = (sessionId: string, revealed: boolean) =>
			postgres.db
				.update(sessions)
				.set({ questionClosed: true, answerRevealed: revealed, updatedAt: touchUpdatedAt(sessions) })
				.where(eq(sessions.id, sessionId));

		it("tells watchers of a slot on screen and open that Q&A is open, with it switched off", async () => {
			const store = slotStore();
			const { id, slot } = await slotCollection();
			const { session } = await store.start(ada, id);

			const opened = await store.setCurrentQuestion(ada, session.id, slot);

			expect(store.stateOf(opened).qa).toEqual({ open: true, slot: true, perMinute: 5 });
			expect(store.stateOf(opened).updatedAt).toBe(opened.updatedAt);
			expect((await store.state(ada, session.id))?.qa).toEqual({ open: true, slot: true, perMinute: 5 });
		});

		it("keeps the slot but closes Q&A for a slot closed before slots stayed open, and opens it again when Q&A is switched on", async () => {
			const store = slotStore();
			const { id, slot } = await slotCollection();
			const { session } = await store.start(ada, id);
			await store.setCurrentQuestion(ada, session.id, slot);

			// As the store closed and revealed a slot before F18b; nothing closes one now.
			await closedBeforeSlotsStayedOpen(session.id, false);
			expect((await store.state(ada, session.id))?.qa).toEqual({ open: false, slot: true, perMinute: 5 });
			await closedBeforeSlotsStayedOpen(session.id, true);
			expect((await store.state(ada, session.id))?.qa).toEqual({ open: false, slot: true, perMinute: 5 });

			const switchedOn = await store.setQa(ada, session.id, { enabled: true, perMinute: 8 });
			expect(store.stateOf(switchedOn).qa).toEqual({ open: true, slot: true, perMinute: 8 });
		});

		it("is no slot for a question of another type, between questions, at the start and once ended", async () => {
			const store = slotStore();
			const { id, slot, other } = await slotCollection();
			const { session } = await store.start(ada, id);
			expect(store.stateOf(session).qa).toEqual({ open: false, slot: false, perMinute: 5 });

			expect(store.stateOf(await store.setCurrentQuestion(ada, session.id, other)).qa.slot).toBe(false);
			await store.setCurrentQuestion(ada, session.id, slot);
			expect(store.stateOf(await store.setCurrentQuestion(ada, session.id, null)).qa.slot).toBe(false);
			await store.setCurrentQuestion(ada, session.id, slot);
			expect(store.stateOf(await store.end(ada, session.id)).qa).toEqual({ open: false, slot: false, perMinute: 5 });
		});

		it("reads whether the question on screen is a slot from its plugin in the registry it was given", async () => {
			const { id, slot } = await slotCollection();
			const flagged = slotStore();
			const { session } = await flagged.start(ada, id);
			await flagged.setCurrentQuestion(ada, session.id, slot);
			const unflagged = createLiveSessionStore(postgres.db, {
				registry: createServerRegistry([{ ...shortPlugin }, { ...shortPlugin, manifest: { ...shortManifest, id: OTHER_TYPE }, type: OTHER_TYPE }]),
			});

			expect((await unflagged.state(ada, session.id))?.qa.slot).toBe(false);
			expect((await flagged.state(ada, session.id))?.qa.slot).toBe(true);
		});

		it("refuses to give the state of a session it did not give", async () => {
			const store = slotStore();
			const { id } = await slotCollection();
			const { session } = await store.start(ada, id);

			expect(() => store.stateOf({ ...session })).toThrow(/did not give/);
		});

		// F18b criterion 1: closeQuestion and setAnswerRevealed refuse a slot on
		// screen with QaSlotStaysOpenError, which the routes answer 409
		// QA_SLOT_STAYS_OPEN, and change nothing. Ownership is checked first.
		describe("a slot stays open until it is cleared (F18b)", () => {
			const slotStaysOpenError = () => {
				const candidate = (liveSessionsModule as unknown as Record<string, unknown>).QaSlotStaysOpenError;
				expect(typeof candidate, "live-sessions exports a class QaSlotStaysOpenError").toBe("function");
				return candidate as new (...parameters: never[]) => Error;
			};
			const flags = async (sessionId: string) =>
				(
					await postgres.db
						.select({ currentQuestionId: sessions.currentQuestionId, questionClosed: sessions.questionClosed, answerRevealed: sessions.answerRevealed })
						.from(sessions)
						.where(eq(sessions.id, sessionId))
				)[0];

			it("throws QaSlotStaysOpenError from closeQuestion for the slot on screen and open, changing nothing", async () => {
				const store = slotStore();
				const { id, slot } = await slotCollection();
				const { session } = await store.start(ada, id);
				const opened = await store.setCurrentQuestion(ada, session.id, slot);

				await expect(store.closeQuestion(ada, session.id, slot)).rejects.toBeInstanceOf(slotStaysOpenError());

				expect(await store.get(ada, session.id)).toEqual(opened);
				expect(await flags(session.id)).toEqual({ currentQuestionId: slot, questionClosed: false, answerRevealed: false });
				expect((await store.state(ada, session.id))?.qa).toEqual({ open: true, slot: true, perMinute: 5 });
			});

			it("throws QaSlotStaysOpenError from closeQuestion for a slot whose question has revealOnClose set, revealing nothing", async () => {
				const store = slotStore();
				const { id, slot } = await slotCollection();
				await postgres.db.update(questions).set({ revealOnClose: true, updatedAt: touchUpdatedAt(questions) }).where(eq(questions.id, slot));
				const { session } = await store.start(ada, id);
				const opened = await store.setCurrentQuestion(ada, session.id, slot);

				await expect(store.closeQuestion(ada, session.id, slot)).rejects.toBeInstanceOf(slotStaysOpenError());

				expect(await store.get(ada, session.id)).toEqual(opened);
				expect(await flags(session.id)).toEqual({ currentQuestionId: slot, questionClosed: false, answerRevealed: false });
			});

			it("throws QaSlotStaysOpenError from setAnswerRevealed for the slot on screen and open, revealed or not, changing nothing", async () => {
				const store = slotStore();
				const { id, slot } = await slotCollection();
				const { session } = await store.start(ada, id);
				const opened = await store.setCurrentQuestion(ada, session.id, slot);

				for (const revealed of [true, false]) {
					await expect(store.setAnswerRevealed(ada, session.id, slot, revealed)).rejects.toBeInstanceOf(slotStaysOpenError());
				}

				expect(await store.get(ada, session.id)).toEqual(opened);
				expect(await flags(session.id)).toEqual({ currentQuestionId: slot, questionClosed: false, answerRevealed: false });
			});

			it("throws QaSlotStaysOpenError from setAnswerRevealed for a slot closed before slots stayed open, revealed or hidden, changing nothing", async () => {
				const store = slotStore();
				const { id, slot } = await slotCollection();
				const { session } = await store.start(ada, id);
				await store.setCurrentQuestion(ada, session.id, slot);

				for (const wasRevealed of [false, true]) {
					await closedBeforeSlotsStayedOpen(session.id, wasRevealed);
					const before = await store.get(ada, session.id);
					for (const revealed of [true, false]) {
						await expect(store.setAnswerRevealed(ada, session.id, slot, revealed)).rejects.toBeInstanceOf(slotStaysOpenError());
					}
					expect(await store.get(ada, session.id)).toEqual(before);
					expect(await flags(session.id)).toEqual({ currentQuestionId: slot, questionClosed: true, answerRevealed: wasRevealed });
				}
			});

			it("throws SessionNotFoundError, not QaSlotStaysOpenError, to another owner with a slot on screen, open or closed before", async () => {
				const store = slotStore();
				const { id, slot } = await slotCollection();
				const { session } = await store.start(ada, id);
				const opened = await store.setCurrentQuestion(ada, session.id, slot);

				await expect(store.closeQuestion(bob, session.id, slot)).rejects.toBeInstanceOf(SessionNotFoundError);
				await expect(store.setAnswerRevealed(bob, session.id, slot, true)).rejects.toBeInstanceOf(SessionNotFoundError);
				expect(await store.get(ada, session.id)).toEqual(opened);
				await closedBeforeSlotsStayedOpen(session.id, false);
				await expect(store.setAnswerRevealed(bob, session.id, slot, true)).rejects.toBeInstanceOf(SessionNotFoundError);
				expect(await flags(session.id)).toEqual({ currentQuestionId: slot, questionClosed: true, answerRevealed: false });
			});

			it("still closes and reveals a question of another type in the same session", async () => {
				const store = slotStore();
				const { id, slot, other } = await slotCollection();
				const { session } = await store.start(ada, id);
				await store.setCurrentQuestion(ada, session.id, slot);
				await expect(store.closeQuestion(ada, session.id, slot)).rejects.toBeInstanceOf(slotStaysOpenError());
				await store.setCurrentQuestion(ada, session.id, other);

				expect(await store.closeQuestion(ada, session.id, other)).toMatchObject({ currentQuestionId: other, questionPhase: "closed" });
				expect(await store.setAnswerRevealed(ada, session.id, other, true)).toMatchObject({ questionPhase: "closed", answerRevealed: true });
			});

			it("decides what is a slot by its plugin in the registry it was given", async () => {
				const { id, slot } = await slotCollection();
				const flagged = slotStore();
				const { session } = await flagged.start(ada, id);
				await flagged.setCurrentQuestion(ada, session.id, slot);
				const unflagged = createLiveSessionStore(postgres.db, {
					registry: createServerRegistry([{ ...shortPlugin }, { ...shortPlugin, manifest: { ...shortManifest, id: OTHER_TYPE }, type: OTHER_TYPE }]),
				});

				await expect(flagged.closeQuestion(ada, session.id, slot)).rejects.toBeInstanceOf(slotStaysOpenError());
				expect(await unflagged.closeQuestion(ada, session.id, slot)).toMatchObject({ currentQuestionId: slot, questionPhase: "closed" });
			});
		});

		// A slot on screen is never closed, so refusing it wins over there being
		// no open question to close.
		describe("a slot closed before slots stayed open", () => {
			it("throws QaSlotStaysOpenError, not NoOpenQuestionError, from closeQuestion, revealed or not, changing nothing", async () => {
				const store = slotStore();
				const { id, slot } = await slotCollection();
				const { session } = await store.start(ada, id);
				await store.setCurrentQuestion(ada, session.id, slot);

				for (const wasRevealed of [false, true]) {
					await closedBeforeSlotsStayedOpen(session.id, wasRevealed);
					const before = await store.get(ada, session.id);

					await expect(store.closeQuestion(ada, session.id, slot)).rejects.toBeInstanceOf(QaSlotStaysOpenError);

					expect(await store.get(ada, session.id)).toEqual(before);
				}
			});

			it("throws SessionNotFoundError from closeQuestion to another owner", async () => {
				const store = slotStore();
				const { id, slot } = await slotCollection();
				const { session } = await store.start(ada, id);
				await store.setCurrentQuestion(ada, session.id, slot);
				await closedBeforeSlotsStayedOpen(session.id, false);

				await expect(store.closeQuestion(bob, session.id, slot)).rejects.toBeInstanceOf(SessionNotFoundError);
			});
		});
	});
});
