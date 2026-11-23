import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Answer } from "@engageed/shared";
import { createLiveSessionStore, type LiveSessionStore } from "../../../src/services/live-sessions";
import type { ParticipantClaims } from "../../../src/services/participant-tokens";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { loadResponseSeams, responseSeamProblems, type ResponseSeams, type ResponseStore } from "../../support/responses";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";
import { pinHead } from "../../support/pins";

// Criterion 3 of F8 "responses", the race (ADR-009): an answer racing the
// close of its question, or the end of its session, is either stored before
// the close or refused with QuestionClosedError, never stored after it. The
// store is called directly, as PUT /api/participants/me/response does after
// verifying the token and parsing the body. Creates and drops a throwaway
// database; skipped when Postgres does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Outcome = { claims: ParticipantClaims; stored: true } | { claims: ParticipantClaims; stored: false; error: unknown };

describe.skipIf(!reachable && !servicesRequired)("the response store racing a close, against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let seams: ResponseSeams;
	let responses: ResponseStore;
	let sessions: LiveSessionStore;

	const query = async (text: string, params: unknown[] = []) => (await postgres.db.$client.query(text, params)).rows;

	/** A live session of a new collection with one open MCQ, and `participantCount` participants. */
	async function liveSession(participantCount: number) {
		const [{ id: ownerId }] = await query(
			"insert into users (oidc_issuer, oidc_subject, email, display_name) values ('https://idp.example.test', $1, $2, 'Ada') returning id",
			[randomUUID(), `${randomUUID()}@example.org`],
		);
		const [{ id: collectionId }] = await query("insert into collections (owner_id, title) values ($1, 'Race') returning id", [
			ownerId,
		]);
		const options = [0, 1, 2].map((i) => ({ id: randomUUID(), text: `Option ${i + 1}`, correct: i === 0 }));
		const [{ id: questionId }] = await query(
			"insert into questions (collection_id, type, position, prompt, content) values ($1, 'mcq', 0, 'Which?', $2) returning id",
			[collectionId, JSON.stringify({ allowMultiple: false, options })],
		);
		const [{ id: sessionId }] = await query(
			`insert into sessions (owner_id, collection_id, join_code, status, started_at, current_question_id)
				values ($1, $2, $3, 'live', now(), $4) returning id`,
			[ownerId, collectionId, randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 8).toUpperCase(), questionId],
		);
		// Opened as the live-session store opens it, with the question's version pinned (F10).
		await pinHead(postgres.db, sessionId, questionId);
		const claims: ParticipantClaims[] = [];
		for (let i = 0; i < participantCount; i++) {
			const [{ id }] = await query("insert into participants (session_id, display_name) values ($1, $2) returning id", [
				sessionId,
				`Student ${i}`,
			]);
			claims.push({ participantId: id, sessionId });
		}
		const answerOf = (i: number): Answer => ({ type: "mcq", optionIds: [options[i % options.length].id] });
		return { ownerId: ownerId as string, sessionId: sessionId as string, questionId: questionId as string, claims, answerOf };
	}

	const storedParticipants = async (sessionId: string) =>
		(await query("select participant_id from responses where session_id = $1 order by participant_id", [sessionId])).map(
			(row) => row.participant_id as string,
		);

	/** Calls `submit` and records whether it stored the answer or threw. */
	const submit = (claims: ParticipantClaims, questionId: string, answer: Answer): Promise<Outcome> => {
		if (typeof responses.submit !== "function") {
			return Promise.resolve({ claims, stored: false, error: new Error("createResponseStore(db).submit does not exist") });
		}
		return responses.submit(claims, questionId, answer).then(
			() => ({ claims, stored: true }),
			(error: unknown) => ({ claims, stored: false, error }),
		);
	};

	/** Every refusal must be the store's QuestionClosedError, never another failure. */
	function expectStoredOrClosed(outcomes: Outcome[]) {
		for (const outcome of outcomes) {
			if (!outcome.stored) {
				expect(outcome.error, String(outcome.error)).toBeInstanceOf(seams.QuestionClosedError);
			}
		}
	}

	/** The SQL each close runs, in a transaction left open, as a close would be mid-flight. */
	const CLOSES = {
		"closing the question": "update sessions set current_question_id = null, updated_at = now() where id = $1",
		"ending the session":
			"update sessions set status = 'ended', ended_at = now(), current_question_id = null, updated_at = now() where id = $1",
	} as const;

	async function closingTransaction(sql: string, sessionId: string) {
		const client = new Client({ connectionString: database.url });
		await client.connect();
		await client.query("begin");
		await client.query(sql, [sessionId]);
		return {
			async finish(how: "commit" | "rollback") {
				await client.query(how);
				await client.end();
			},
		};
	}

	beforeAll(async () => {
		seams = await loadResponseSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		responses = seams.createResponseStore(postgres.db);
		sessions = createLiveSessionStore(postgres.db);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await query("truncate users cascade");
	});

	it("loads the F8 seams (createResponseStore with submit, QuestionClosedError)", () => {
		expect(responseSeamProblems().filter((problem) => problem.includes("services/responses"))).toEqual([]);
		expect(typeof responses.submit).toBe("function");
	});

	it("stores an answer to the open question, and refuses one once the question is closed", async () => {
		const { sessionId, questionId, claims, answerOf, ownerId } = await liveSession(2);

		const before = await submit(claims[0], questionId, answerOf(0));
		await sessions.setCurrentQuestion(ownerId, sessionId, null);
		const after = await submit(claims[1], questionId, answerOf(1));

		expect(before.stored, String(!before.stored && before.error)).toBe(true);
		expect(after.stored).toBe(false);
		expectStoredOrClosed([after]);
		expect(await storedParticipants(sessionId)).toEqual([claims[0].participantId]);
	});

	for (const [name, sql] of Object.entries(CLOSES)) {
		describe(`answers in flight while ${name} commits`, () => {
			it("wait for the close and are all refused with QuestionClosedError, storing nothing", async () => {
				const { sessionId, questionId, claims, answerOf } = await liveSession(6);
				const closing = await closingTransaction(sql, sessionId);

				const pending = Promise.all(claims.map((c, i) => submit(c, questionId, answerOf(i))));
				await sleep(400);
				// Under the lock nothing can have been stored yet; a store that reads the
				// committed row without locking it would already have written here.
				expect(await storedParticipants(sessionId)).toEqual([]);
				await closing.finish("commit");
				const outcomes = await pending;

				expect(outcomes.filter((outcome) => outcome.stored)).toEqual([]);
				expectStoredOrClosed(outcomes);
				expect(await storedParticipants(sessionId)).toEqual([]);
			});

			it("are all stored when that close rolls back instead", async () => {
				const { sessionId, questionId, claims, answerOf } = await liveSession(6);
				const closing = await closingTransaction(sql, sessionId);

				const pending = Promise.all(claims.map((c, i) => submit(c, questionId, answerOf(i))));
				await sleep(400);
				await closing.finish("rollback");
				const outcomes = await pending;

				for (const outcome of outcomes) {
					expect(outcome.stored, String(!outcome.stored && outcome.error)).toBe(true);
				}
				expect(await storedParticipants(sessionId)).toEqual(claims.map((c) => c.participantId).sort());
			});
		});
	}

	for (const close of ["setCurrentQuestion(null)", "end"] as const) {
		it(`answers many submits racing ${close}: each stored before the close or refused, and nothing stored once it returns`, async () => {
			for (let round = 0; round < 4; round++) {
				const { sessionId, questionId, claims, answerOf, ownerId } = await liveSession(16);
				let atClose: string[] | undefined;

				const submits = claims.map((c, i) => sleep(i % 4).then(() => submit(c, questionId, answerOf(i))));
				const closed = sleep(1)
					.then(() =>
						close === "end" ? sessions.end(ownerId, sessionId) : sessions.setCurrentQuestion(ownerId, sessionId, null),
					)
					.then(async () => {
						atClose = await storedParticipants(sessionId);
					});
				const outcomes = await Promise.all(submits);
				await closed;

				expectStoredOrClosed(outcomes);
				const stored = outcomes.filter((outcome) => outcome.stored).map((outcome) => outcome.claims.participantId);
				const rows = await storedParticipants(sessionId);
				// Exactly the answers that were acknowledged were stored...
				expect(rows).toEqual([...stored].sort());
				// ...and every one of them was already there when the close returned.
				expect(rows).toEqual(atClose);
				// Once closed, nobody gets in.
				const late = await submit(claims[0], questionId, answerOf(1));
				expect(late.stored).toBe(false);
				expectStoredOrClosed([late]);
			}
		});
	}
});
