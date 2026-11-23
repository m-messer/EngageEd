import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Answer } from "@engageed/shared";
import { databaseNow, questions, responses, sessionQuestions } from "@engageed/db";
import { AnswerError } from "../../../src/question-types";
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

	const query = async (text: string, params: unknown[] = []) => (await postgres.db.$client.query(text, params)).rows;

	/** A live session of a new collection with two MCQs, the first open, and one participant. */
	async function live() {
		const [{ id: ownerId }] = await query(
			"insert into users (oidc_issuer, oidc_subject, email, display_name) values ('https://idp.example.test', $1, $2, 'Ada') returning id",
			[randomUUID(), `${randomUUID()}@example.org`],
		);
		const [{ id: collectionId }] = await query("insert into collections (owner_id, title) values ($1, 'Week 8') returning id", [
			ownerId,
		]);
		const options = [0, 1, 2].map((i) => ({ id: randomUUID(), text: `Option ${i + 1}`, correct: i === 0 }));
		const questionIds: string[] = [];
		for (const position of [0, 1]) {
			const [{ id }] = await query(
				"insert into questions (collection_id, type, position, prompt, content) values ($1, 'mcq', $2, 'Which?', $3) returning id",
				[collectionId, position, JSON.stringify({ allowMultiple: false, options })],
			);
			questionIds.push(id);
		}
		const [{ id: sessionId }] = await query(
			`insert into sessions (owner_id, collection_id, join_code, status, started_at, current_question_id)
				values ($1, $2, $3, 'live', now(), $4) returning id`,
			[ownerId, collectionId, randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase(), questionIds[0]],
		);
		// Opened as the live-session store opens it, with the question's version pinned (F10).
		await pinHead(postgres.db, sessionId, questionIds[0]);
		const [{ id: participantId }] = await query(
			"insert into participants (session_id, display_name) values ($1, 'Sam') returning id",
			[sessionId],
		);
		return {
			ownerId: ownerId as string,
			sessionId: sessionId as string,
			questionIds,
			optionIds: options.map((option) => option.id),
			claims: { participantId: participantId as string, sessionId: sessionId as string },
		};
	}

	const stored = async (sessionId: string) =>
		query("select participant_id, question_id, answer from responses where session_id = $1", [sessionId]);

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await query("truncate users cascade");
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
			await query("update sessions set status = 'ended', ended_at = now() where id = $1", [sessionId]);
			await expect(store.submit(claims, questionIds[0], mcq(optionIds[0]))).rejects.toBeInstanceOf(QuestionClosedError);
			expect(await stored(sessionId)).toEqual([]);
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
			await query("update sessions set current_question_id = null where id = $1", [sessionId]);
			expect(await store.current(claims)).toEqual({ question: null, answer: null });
			expect(await store.current({ ...claims, participantId: randomUUID() })).toBeUndefined();
		});

		it("gives a null answer when the stored one no longer parses", async () => {
			const store = createResponseStore(postgres.db);
			const { claims, questionIds, optionIds } = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await query("update responses set answer = '{\"type\":\"gone\"}'");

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
			expect(await store.answers(ownerId, sessionId, questionIds[0])).toEqual([mcq(optionIds[1])]);
			for (const [owner, session, question] of [
				[other.ownerId, sessionId, questionIds[0]],
				[ownerId, sessionId, other.questionIds[0]],
				[ownerId, "not-a-uuid", questionIds[0]],
				[ownerId, sessionId, "not-a-uuid"],
			]) {
				expect(await store.question(owner, session, question)).toBeUndefined();
				expect(await store.answers(owner, session, question)).toEqual([]);
			}
		});

		it("leave out a stored answer that no longer parses", async () => {
			const store = createResponseStore(postgres.db);
			const { ownerId, claims, questionIds, optionIds, sessionId } = await live();
			await store.submit(claims, questionIds[0], mcq(optionIds[1]));
			await query("update responses set answer = '{\"type\":\"gone\"}'");

			expect(await store.answers(ownerId, sessionId, questionIds[0])).toEqual([]);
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
