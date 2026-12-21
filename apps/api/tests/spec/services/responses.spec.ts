import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { AnswerEnvelope as Answer } from "@engageed/shared";
import {
	answerGroups,
	collections,
	databaseNow,
	participants,
	questions,
	questionVersions,
	responses,
	sessionQuestions,
	sessions,
	users,
} from "@engageed/db";
import { AnswerError } from "@engageed/plugin-sdk";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import {
	createResponseStore,
	ParticipantNotFoundError,
	QuestionClosedError,
} from "../../../src/services/responses";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";
import { pinHead } from "../../support/pins";

// Integration test: creates and drops a throwaway database. The REST
// behaviour is in tests/spec/acceptance/responses*.spec.ts, and the race with
// a close in responses.live.spec.ts next to this file.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const mcq = (...optionIds: string[]): Answer => ({ type: "mcq", optionIds });

describe("createResponseStore when Postgres is unreachable", () => {
	it("throws DependencyUnavailableError from every method", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const store = createResponseStore(postgres.db);
		const claims = { participantId: randomUUID(), sessionId: randomUUID() };
		try {
			for (const attempt of [
				() => store.current(claims),
				() => store.submit(claims, randomUUID(), mcq(randomUUID())),
				() => store.question(randomUUID(), randomUUID(), randomUUID()),
				() => store.answers(randomUUID(), randomUUID(), randomUUID()),
			]) {
				const error = await attempt().catch((failure: unknown) => failure);
				expect(error).toBeInstanceOf(DependencyUnavailableError);
			}
		} finally {
			await postgres.close();
		}
	});
});

describe.skipIf(!reachable && !servicesRequired)("createResponseStore against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;

	/** A live session of a new collection with two MCQs, the first open, and one participant. */
	async function live() {
		const [{ id: ownerId }] = await postgres.db
			.insert(users)
			.values({
				oidcIssuer: "https://idp.example.test",
				oidcSubject: randomUUID(),
				email: `${randomUUID()}@example.org`,
				displayName: "Ada",
			})
			.returning({ id: users.id });
		const [{ id: collectionId }] = await postgres.db
			.insert(collections)
			.values({ ownerId, title: "Week 8" })
			.returning({ id: collections.id });
		const options = [0, 1, 2].map((i) => ({ id: randomUUID(), text: `Option ${i + 1}`, correct: i === 0 }));
		const questionIds: string[] = [];
		for (const position of [0, 1]) {
			const [{ id }] = await postgres.db
				.insert(questions)
				.values({ collectionId, type: "mcq", position, prompt: "Which?", content: { allowMultiple: false, options } })
				.returning({ id: questions.id });
			questionIds.push(id);
		}
		const [{ id: sessionId }] = await postgres.db
			.insert(sessions)
			.values({
				ownerId,
				collectionId,
				joinCode: randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase(),
				status: "live",
				startedAt: databaseNow(),
				currentQuestionId: questionIds[0],
			})
			.returning({ id: sessions.id });
		// Opened as the live-session store opens it, with the question's version pinned (F10).
		await pinHead(postgres.db, sessionId, questionIds[0]);
		const [{ id: participantId }] = await postgres.db
			.insert(participants)
			.values({ sessionId, displayName: "Sam" })
			.returning({ id: participants.id });
		return {
			ownerId,
			sessionId,
			questionIds,
			optionIds: options.map((option) => option.id),
			claims: { participantId, sessionId },
		};
	}

	const stored = async (sessionId: string) =>
		postgres.db
			.select({ participant_id: responses.participantId, question_id: responses.questionId, answer: responses.answer })
			.from(responses)
			.where(eq(responses.sessionId, sessionId));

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
	});

	describe("submit", () => {
		it("stores the answer to the open question, then replaces it, keeping one row", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds, sessionId } = await live();

			const first = await store.submit(claims, questionIds[0], mcq(optionIds[0]));
			const second = await store.submit(claims, questionIds[0], mcq(optionIds[2]));

			expect(first.answer).toEqual(mcq(optionIds[0]));
			expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
			expect(await stored(sessionId)).toEqual([
				{ participant_id: claims.participantId, question_id: questionIds[0], answer: mcq(optionIds[2]) },
			]);
		});

		it("throws QuestionClosedError for a question that is not open, storing nothing", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds, sessionId } = await live();

			for (const questionId of [questionIds[1], randomUUID(), "not-a-uuid"]) {
				await expect(store.submit(claims, questionId, mcq(optionIds[0]))).rejects.toBeInstanceOf(QuestionClosedError);
			}
			await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, sessionId));
			await expect(store.submit(claims, questionIds[0], mcq(optionIds[0]))).rejects.toBeInstanceOf(QuestionClosedError);
			expect(await stored(sessionId)).toEqual([]);
		});

		it("throws QuestionClosedError once the question on screen is closed, keeping the answer sent while it was open (ADR-011)", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds, sessionId } = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await postgres.db.update(sessions).set({ questionClosed: true }).where(eq(sessions.id, sessionId));

			await expect(store.submit(claims, questionIds[0], mcq(optionIds[2]))).rejects.toBeInstanceOf(QuestionClosedError);
			expect(await stored(sessionId)).toEqual([
				{ participant_id: claims.participantId, question_id: questionIds[0], answer: mcq(optionIds[1]) },
			]);
		});

		it("throws ParticipantNotFoundError when the participant is not one of the session's", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds } = await live();
			const other = await live();

			for (const wrong of [
				{ ...claims, participantId: randomUUID() },
				{ ...claims, sessionId: other.sessionId },
			]) {
				await expect(store.submit(wrong, questionIds[0], mcq(optionIds[0]))).rejects.toBeInstanceOf(ParticipantNotFoundError);
			}
		});

		it("throws the type's AnswerError for an answer that does not fit, storing nothing", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds, sessionId } = await live();

			await expect(store.submit(claims, questionIds[0], mcq(optionIds[0], optionIds[1]))).rejects.toBeInstanceOf(AnswerError);
			await expect(store.submit(claims, questionIds[0], mcq(randomUUID()))).rejects.toBeInstanceOf(AnswerError);
			expect(await stored(sessionId)).toEqual([]);
		});
	});

	describe("current", () => {
		it("gives the open question's student view and the participant's answer, or nulls, or undefined for no such participant", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds, sessionId } = await live();

			const before = await store.current(claims);
			expect(before?.question).toMatchObject({ id: questionIds[0], type: "mcq", prompt: "Which?" });
			expect(JSON.stringify(before)).not.toMatch(/correct/);
			expect(before?.answer).toBeNull();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			expect((await store.current(claims))?.answer).toEqual(mcq(optionIds[1]));
			await postgres.db.update(sessions).set({ currentQuestionId: null }).where(eq(sessions.id, sessionId));
			expect(await store.current(claims)).toEqual({ question: null, phase: null, answer: null, feedback: null });
			expect(await store.current({ ...claims, participantId: randomUUID() })).toBeUndefined();
		});

		it("gives the closed question on screen with phase closed, the participant's answer and no feedback (ADR-011)", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds, sessionId } = await live();
			expect((await store.current(claims))?.phase).toBe("open");
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await postgres.db.update(sessions).set({ questionClosed: true }).where(eq(sessions.id, sessionId));

			const closed = await store.current(claims);

			expect(closed).toMatchObject({ phase: "closed", answer: mcq(optionIds[1]), feedback: null });
			expect(closed?.question).toMatchObject({ id: questionIds[0], type: "mcq", prompt: "Which?" });
			expect(JSON.stringify(closed)).not.toMatch(/correct/);
		});

		it("gives feedback only while the closed question's answer is revealed: the verdict, the correct options and the explanation, all of the pinned version (ADR-011)", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds, sessionId } = await live();
			// A pinned version whose correct option and explanation the head then moves on from.
			const pinnedOptions = optionIds.map((id, i) => ({ id, text: `Option ${i + 1}`, correct: i === 1 }));
			const [pinned] = await postgres.db
				.select({ collectionId: questions.collectionId })
				.from(questions)
				.where(eq(questions.id, questionIds[0]));
			const [version] = await postgres.db
				.insert(questionVersions)
				.values({
					questionId: questionIds[0],
					collectionId: pinned.collectionId,
					number: 2,
					type: "mcq",
					prompt: "Which?",
					content: { allowMultiple: false, options: pinnedOptions },
					explanation: "Option 2, as the pinned version says.",
				})
				.returning({ id: questionVersions.id });
			await postgres.db.update(sessionQuestions).set({ questionVersionId: version.id }).where(eq(sessionQuestions.sessionId, sessionId));
			await postgres.db.update(questions).set({ explanation: "The head's explanation.", updatedAt: databaseNow() }).where(eq(questions.id, questionIds[0]));
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			const unanswered = { participantId: (await postgres.db.insert(participants).values({ sessionId, displayName: "Kim" }).returning({ id: participants.id }))[0].id, sessionId };

			await postgres.db.update(sessions).set({ questionClosed: true }).where(eq(sessions.id, sessionId));
			expect((await store.current(claims))?.feedback).toBeNull();
			await postgres.db.update(sessions).set({ answerRevealed: true }).where(eq(sessions.id, sessionId));

			const revealed = await store.current(claims);
			expect(revealed).toMatchObject({ phase: "closed", answer: mcq(optionIds[1]) });
			expect(revealed?.feedback).toEqual({
				type: "mcq",
				verdict: "correct",
				correctOptionIds: [optionIds[1]],
				explanation: "Option 2, as the pinned version says.",
			});
			expect((await store.current(unanswered))?.feedback).toEqual({
				type: "mcq",
				verdict: "unanswered",
				correctOptionIds: [optionIds[1]],
				explanation: "Option 2, as the pinned version says.",
			});
			await postgres.db.update(sessions).set({ answerRevealed: false }).where(eq(sessions.id, sessionId));
			expect((await store.current(claims))?.feedback).toBeNull();
		});

		it("gives a null answer when the stored one no longer parses", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds } = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await postgres.db.update(responses).set({ answer: { type: "gone" } });

			expect((await store.current(claims))?.answer).toBeNull();
		});
	});

	describe("question and answers", () => {
		it("give the owner's question of the session and this session's answers, and nothing to anyone else", async () => {
			const store = createResponseStore(postgres.db);
			const { ownerId, claims, questionIds, optionIds, sessionId } = await live();
			const other = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await store.submit(other.claims, other.questionIds[0], mcq(other.optionIds[0]));

			expect(await store.question(ownerId, sessionId, questionIds[1])).toMatchObject({ id: questionIds[1], type: "mcq" });
			expect(await store.answers(ownerId, sessionId, questionIds[0])).toEqual({
				entries: [{ answer: mcq(optionIds[1]), evaluation: null }],
				groups: [],
			});
			for (const [owner, session, question] of [
				[other.ownerId, sessionId, questionIds[0]],
				[ownerId, sessionId, other.questionIds[0]],
				[ownerId, "not-a-uuid", questionIds[0]],
				[ownerId, sessionId, "not-a-uuid"],
			]) {
				expect(await store.question(owner, session, question)).toBeUndefined();
				expect(await store.answers(owner, session, question)).toEqual({ entries: [], groups: [] });
			}
		});

		it("leave out a stored answer that no longer parses", async () => {
			const store = createResponseStore(postgres.db);
			const { ownerId, claims, questionIds, optionIds, sessionId } = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await postgres.db.update(responses).set({ answer: { type: "gone" } });

			expect(await store.answers(ownerId, sessionId, questionIds[0])).toEqual({ entries: [], groups: [] });
		});
	});

	describe("stored checks and answer groups (ADR-013)", () => {
		/** Inserts answer groups for the question in the session, on the version it pins, at the positions given. */
		async function addGroups(sessionId: string, questionId: string, groups: { position: number; canonical: string }[]) {
			const [pin] = await postgres.db
				.select({ collectionId: sessionQuestions.collectionId, versionId: sessionQuestions.questionVersionId })
				.from(sessionQuestions)
				.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
			const rows = await postgres.db
				.insert(answerGroups)
				.values(
					groups.map(({ position, canonical }) => ({
						sessionId,
						collectionId: pin.collectionId,
						questionId,
						questionVersionId: pin.versionId,
						position,
						canonical,
						correct: position === 0,
					})),
				)
				.returning({ id: answerGroups.id, position: answerGroups.position });
			return new Map(rows.map(({ id, position }) => [position, id]));
		}

		it("give each answer with its stored check, and this session's groups of the question in position order", async () => {
			const store = createResponseStore(postgres.db);
			const { ownerId, claims, questionIds, optionIds, sessionId } = await live();
			const other = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			const ids = await addGroups(sessionId, questionIds[0], [
				{ position: 1, canonical: "second" },
				{ position: 0, canonical: "first" },
			]);
			await addGroups(other.sessionId, other.questionIds[0], [{ position: 0, canonical: "theirs" }]);
			const evaluation = { status: "evaluated", correct: false, groupId: ids.get(1), canonical: null };
			await postgres.db.update(responses).set({ evaluation }).where(eq(responses.sessionId, sessionId));

			expect(await store.answers(ownerId, sessionId, questionIds[0])).toEqual({
				entries: [{ answer: mcq(optionIds[1]), evaluation }],
				groups: [
					{ id: ids.get(0), position: 0, canonical: "first", correct: true },
					{ id: ids.get(1), position: 1, canonical: "second", correct: false },
				],
			});
			expect(await store.answers(other.ownerId, sessionId, questionIds[0])).toEqual({ entries: [], groups: [] });
		});

		it("give a check stored before the rename, under the old latex key, with canonical (ADR-015, K5)", async () => {
			const store = createResponseStore(postgres.db);
			const { ownerId, claims, questionIds, optionIds, sessionId } = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await postgres.db
				.update(responses)
				.set({ evaluation: { status: "evaluated", correct: true, groupId: null, latex: "x+1" } })
				.where(eq(responses.sessionId, sessionId));

			const { entries } = await store.answers(ownerId, sessionId, questionIds[0]);

			expect(entries).toEqual([
				{ answer: mcq(optionIds[1]), evaluation: { status: "evaluated", correct: true, groupId: null, canonical: "x+1" } },
			]);
		});

		it("count a stored check that no longer parses as a check that failed", async () => {
			const store = createResponseStore(postgres.db);
			const { ownerId, claims, questionIds, optionIds, sessionId } = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await postgres.db.update(responses).set({ evaluation: { status: "evaluated", correct: "secret" } });

			const { entries } = await store.answers(ownerId, sessionId, questionIds[0]);

			expect(entries).toEqual([{ answer: mcq(optionIds[1]), evaluation: { status: "failed", reason: "rejected" } }]);
		});
	});

	describe("through the version the session pins (ADR-010)", () => {
		/** Moves the head on from the pin: a new prompt and the third option swapped for a new one. */
		async function moveHead(questionId: string, optionIds: string[]) {
			const options = [optionIds[0], optionIds[1], randomUUID()].map((id, i) => ({ id, text: `New ${i + 1}`, correct: i === 0 }));
			await postgres.db
				.update(questions)
				.set({ prompt: "Moved on", content: { allowMultiple: false, options }, updatedAt: databaseNow() })
				.where(eq(questions.id, questionId));
			return options.map((option) => option.id);
		}

		it("submit checks the answer against the pinned version and stores that version's id", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds, sessionId } = await live();
			const headOptionIds = await moveHead(questionIds[0], optionIds);

			await expect(store.submit(claims, questionIds[0], mcq(headOptionIds[2]))).rejects.toBeInstanceOf(AnswerError);
			await store.submit(claims, questionIds[0], mcq(optionIds[2]));

			expect(
				await postgres.db
					.select({ questionVersionId: responses.questionVersionId })
					.from(responses)
					.where(eq(responses.sessionId, sessionId)),
			).toEqual(
				await postgres.db
					.select({ questionVersionId: sessionQuestions.questionVersionId })
					.from(sessionQuestions)
					.where(eq(sessionQuestions.sessionId, sessionId)),
			);
		});

		it("current shows the pinned version's prompt and options", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds } = await live();
			await moveHead(questionIds[0], optionIds);

			const shown = await store.current(claims);

			expect(shown?.question).toMatchObject({ id: questionIds[0], prompt: "Which?" });
			expect(shown?.question?.content).toMatchObject({ options: optionIds.map((id) => ({ id })) });
		});

		it("question gives the pinned version for a question the session pins, and the head for one it has not opened", async () => {
			const store = createResponseStore(postgres.db);
			const { ownerId, questionIds, optionIds, sessionId } = await live();
			await moveHead(questionIds[0], optionIds);
			await moveHead(questionIds[1], optionIds);

			expect(await store.question(ownerId, sessionId, questionIds[0])).toMatchObject({ id: questionIds[0], prompt: "Which?" });
			expect(await store.question(ownerId, sessionId, questionIds[1])).toMatchObject({ id: questionIds[1], prompt: "Moved on" });
		});
	});
});
