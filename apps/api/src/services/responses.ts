import { sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { type Answer, answerSchema, type CurrentQuestionResponse, type Question } from "@engageed/shared";
import * as schema from "../db/schema";
import { participants, questions, responses, sessions } from "../db/schema";
import { touchUpdatedAt } from "../db/timestamps";
import { AnswerError, toStudentQuestion, validateAnswer } from "../question-types";
import { ownedCollection } from "./collections";
import type { ParticipantClaims } from "./participant-tokens";
import { driverError, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";
import { toQuestion } from "./questions";

/** The question is not the open question of the participant's live session (ADR-009); nothing was stored. */
export class QuestionClosedError extends Error {
	constructor() {
		super("question is closed");
		this.name = "QuestionClosedError";
	}
}

/** The token's participant is not (or no longer) a participant of the token's session. */
export class ParticipantNotFoundError extends Error {
	constructor() {
		super("participant not found");
		this.name = "ParticipantNotFoundError";
	}
}

/** What `submit` stored. */
export type StoredAnswer = { answer: Answer; updatedAt: string };

/**
 * Students' answers (ADR-009). The participant methods trust the claims they
 * are given: the route verifies the participant token first. The instructor
 * methods take the owner's id first and treat another owner's session as one
 * that does not exist.
 */
export type ResponseStore = {
	/** The open question as the participant sees it and their answer to it; undefined if the participant is gone. */
	current(claims: ParticipantClaims): Promise<CurrentQuestionResponse | undefined>;
	/**
	 * Stores the participant's answer to `questionId`, replacing any earlier
	 * one, in one transaction that holds the session row FOR SHARE, so a close
	 * racing it either waits for the commit or makes it throw. Throws
	 * `ParticipantNotFoundError`, `QuestionClosedError` or the type's
	 * `AnswerError`, storing nothing.
	 */
	submit(claims: ParticipantClaims, questionId: string, answer: Answer): Promise<StoredAnswer>;
	/** A question of the owner's session's collection, open or not; undefined otherwise. */
	question(ownerId: string, sessionId: string, questionId: string): Promise<Question | undefined>;
	/**
	 * The stored answers to that question in the owner's session (empty if it
	 * is not theirs). An answer that no longer parses is left out.
	 */
	answers(ownerId: string, sessionId: string, questionId: string): Promise<Answer[]>;
};

const STORE = "responses";

type Db = NodePgDatabase<typeof schema>;

type QuestionColumns = {
	question_id: string;
	collection_id: string;
	type: string;
	position: number;
	prompt: string;
	content: unknown;
	created_at: Date | string;
	updated_at: Date | string;
};

/** The columns `toQuestionRow` reads, from the questions table as `q`. */
const QUESTION_COLUMNS = sql`q.id as question_id, q.collection_id, q.type, q.position, q.prompt, q.content,
	q.created_at, q.updated_at`;

/** Checked with the shared stored schema, so unvalidated content never reaches a student or a tally. */
function toStoredQuestion(row: QuestionColumns): Question {
	return toQuestion({
		id: row.question_id,
		collectionId: row.collection_id,
		type: row.type,
		position: row.position,
		prompt: row.prompt,
		content: row.content,
		// Not read here, and never sent from this store.
		hasResponses: false,
		createdAt: new Date(row.created_at),
		updatedAt: new Date(row.updated_at),
	});
}

/** A stored answer, or undefined when it no longer parses (its value is never logged). */
function toAnswer(value: unknown): Answer | undefined {
	const parsed = answerSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

const isMalformedId = (error: unknown) => driverError(error).code === INVALID_TEXT_REPRESENTATION;

export function createResponseStore(db: Db): ResponseStore {
	/** `run`, with a malformed id as `onMalformed` and every unexpected failure safe to log (or a 503). */
	async function attempt<T>(operation: string, run: () => Promise<T>, onMalformed: () => T): Promise<T> {
		try {
			return await run();
		} catch (error) {
			if (error instanceof QuestionClosedError || error instanceof ParticipantNotFoundError || error instanceof AnswerError) {
				throw error;
			}
			if (isMalformedId(error)) {
				return onMalformed();
			}
			throw queryFailure(STORE, operation, error);
		}
	}

	/** The owner's session `sessionId` (the sessions table, unaliased), in a WHERE that authorises itself. */
	const ownedSession = (ownerId: string, sessionId: string): SQL =>
		sql`${sessions.id} = ${sessionId} and ${sessions.ownerId} = ${ownerId}
			and ${ownedCollection(ownerId, sessions.collectionId)} and ${sessions.status} <> 'draft'`;

	return {
		current({ participantId, sessionId }) {
			return attempt(
				"lookup",
				async () => {
					const { rows } = await db.execute<Partial<QuestionColumns> & { answer: unknown }>(
						sql`select ${QUESTION_COLUMNS}, r.answer
							from ${participants} p join ${sessions} s on s.id = p.session_id
								left join ${questions} q on s.status = 'live' and q.id = s.current_question_id
									and q.collection_id = s.collection_id
								left join ${responses} r on r.session_id = s.id and r.question_id = q.id and r.participant_id = p.id
							where p.id = ${participantId} and p.session_id = ${sessionId} and s.status in ('live', 'ended')`,
					);
					const [row] = rows;
					if (!row) {
						return undefined;
					}
					if (row.question_id === null || row.question_id === undefined) {
						return { question: null, answer: null };
					}
					return {
						question: toStudentQuestion(toStoredQuestion(row as QuestionColumns)),
						answer: row.answer === null ? null : (toAnswer(row.answer) ?? null),
					};
				},
				() => undefined,
			);
		},

		submit({ participantId, sessionId }, questionId, answer) {
			const closed = () => {
				throw new QuestionClosedError();
			};
			return attempt(
				"submit",
				() =>
					db.transaction(async (tx) => {
						// The session row FOR SHARE: opening, closing or ending it waits
						// for this commit, and if one committed first, Postgres re-checks
						// the WHERE against the changed row and this finds nothing. The
						// participant FOR KEY SHARE, so it cannot be deleted under the
						// insert (a rename still goes ahead).
						const { rows } = await tx.execute<QuestionColumns>(
							sql`select ${QUESTION_COLUMNS}
								from ${sessions} s join ${participants} p on p.session_id = s.id
									join ${questions} q on q.id = s.current_question_id and q.collection_id = s.collection_id
								where s.id = ${sessionId} and p.id = ${participantId} and s.status = 'live'
									and s.current_question_id = ${questionId}
								for share of s for key share of p`,
						);
						const [row] = rows;
						if (!row) {
							const { rows: found } = await tx.execute(
								sql`select 1 from ${participants} where id = ${participantId} and session_id = ${sessionId}`,
							);
							throw found.length === 0 ? new ParticipantNotFoundError() : new QuestionClosedError();
						}
						// An open question cannot be edited, so this is the content until the commit.
						validateAnswer(toStoredQuestion(row), answer);
						const { rows: upserted } = await tx.execute<{ answer: unknown; updated_at: Date | string }>(
							sql`insert into ${responses} (session_id, collection_id, participant_id, question_id, answer)
								values (${sessionId}, ${row.collection_id}, ${participantId}, ${row.question_id}, ${JSON.stringify(answer)}::jsonb)
								on conflict on constraint responses_session_id_question_id_participant_id_unique
								do update set answer = excluded.answer, updated_at = ${touchUpdatedAt(responses)}
								returning answer, updated_at`,
						);
						return { answer: answerSchema.parse(upserted[0].answer), updatedAt: new Date(upserted[0].updated_at).toISOString() };
					}),
				closed,
			);
		},

		question(ownerId, sessionId, questionId) {
			return attempt(
				"lookup",
				async () => {
					const { rows } = await db.execute<QuestionColumns>(
						sql`select ${QUESTION_COLUMNS}
							from ${sessions} join ${questions} q on q.collection_id = ${sessions.collectionId}
							where ${ownedSession(ownerId, sessionId)} and q.id = ${questionId}`,
					);
					return rows[0] && toStoredQuestion(rows[0]);
				},
				() => undefined,
			);
		},

		answers(ownerId, sessionId, questionId) {
			return attempt(
				"lookup",
				async () => {
					const { rows } = await db.execute<{ answer: unknown }>(
						sql`select r.answer from ${responses} r join ${sessions} on ${sessions.id} = r.session_id
							where ${ownedSession(ownerId, sessionId)} and r.question_id = ${questionId}`,
					);
					const answers = rows.map((row) => toAnswer(row.answer));
					const parsed = answers.filter((value): value is Answer => value !== undefined);
					if (parsed.length < answers.length) {
						// Counted, never shown: the answers are students' own words.
						console.warn(`${STORE}: left out ${answers.length - parsed.length} stored answer(s) that do not parse`);
					}
					return parsed;
				},
				() => [],
			);
		},
	};
}
