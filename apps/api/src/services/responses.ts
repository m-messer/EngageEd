import { and, eq, getTableColumns, inArray, ne } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { type Answer, answerSchema, type CurrentQuestionResponse, type Question } from "@engageed/shared";
import { participants, questions, responses, schema, sessions, touchUpdatedAt } from "@engageed/db";
import { AnswerError, toStudentQuestion, validateAnswer } from "../question-types";
import { ownedCollection } from "./collections";
import type { ParticipantClaims } from "./participant-tokens";
import { driverError, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";
import { hasResponses, inUse, toQuestion } from "./questions";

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
	/**
	 * A question of the owner's session's collection, open or not, as that
	 * session shows it; undefined otherwise. `hasResponses` and `inUse` say
	 * whether it has been answered in any session and is on screen now.
	 */
	question(ownerId: string, sessionId: string, questionId: string): Promise<Question | undefined>;
	/**
	 * The stored answers to that question in the owner's session (empty if it
	 * is not theirs). An answer that no longer parses is left out.
	 */
	answers(ownerId: string, sessionId: string, questionId: string): Promise<Answer[]>;
};

const STORE = "responses";

type Db = NodePgDatabase<typeof schema>;

/** Every column of a question, which `toStoredQuestion` reads. */
const questionColumns = getTableColumns(questions);

/** Checked with the shared stored schema, so unvalidated content never reaches a student or a tally. */
function toStoredQuestion(row: typeof questions.$inferSelect): Question {
	// Placeholders: neither the student view nor the answer check reads hasResponses or inUse.
	return toQuestion({ ...row, hasResponses: false, inUse: false });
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

	/** The owner's session `sessionId`, in a WHERE that authorises itself. */
	const ownedSession = (ownerId: string, sessionId: string) =>
		and(
			eq(sessions.id, sessionId),
			eq(sessions.ownerId, ownerId),
			ownedCollection(ownerId, sessions.collectionId),
			ne(sessions.status, "draft"),
		);

	return {
		current({ participantId, sessionId }) {
			return attempt(
				"lookup",
				async () => {
					const [row] = await db
						.select({ question: questionColumns, answer: responses.answer })
						.from(participants)
						.innerJoin(sessions, eq(sessions.id, participants.sessionId))
						.leftJoin(
							questions,
							and(
								eq(sessions.status, "live"),
								eq(questions.id, sessions.currentQuestionId),
								eq(questions.collectionId, sessions.collectionId),
							),
						)
						.leftJoin(
							responses,
							and(
								eq(responses.sessionId, sessions.id),
								eq(responses.questionId, questions.id),
								eq(responses.participantId, participants.id),
							),
						)
						.where(
							and(
								eq(participants.id, participantId),
								eq(participants.sessionId, sessionId),
								inArray(sessions.status, ["live", "ended"]),
							),
						);
					if (!row) {
						return undefined;
					}
					if (row.question === null) {
						return { question: null, answer: null };
					}
					return {
						question: toStudentQuestion(toStoredQuestion(row.question)),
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
						// The participant FOR KEY SHARE, so it cannot be deleted under the
						// insert (a rename still goes ahead).
						const [participant] = await tx
							.select({ id: participants.id })
							.from(participants)
							.where(and(eq(participants.id, participantId), eq(participants.sessionId, sessionId)))
							.for("key share");
						if (!participant) {
							throw new ParticipantNotFoundError();
						}
						// The session row FOR SHARE: opening, closing or ending it waits
						// for this commit, and if one committed first, Postgres re-checks
						// the WHERE against the changed row and this finds nothing.
						const [question] = await tx
							.select(questionColumns)
							.from(sessions)
							.innerJoin(
								questions,
								and(eq(questions.id, sessions.currentQuestionId), eq(questions.collectionId, sessions.collectionId)),
							)
							.where(and(eq(sessions.id, sessionId), eq(sessions.status, "live"), eq(sessions.currentQuestionId, questionId)))
							.for("share", { of: sessions });
						if (!question) {
							throw new QuestionClosedError();
						}
						// An open question cannot be edited, so this is the content until the commit.
						validateAnswer(toStoredQuestion(question), answer);
						const [stored] = await tx
							.insert(responses)
							.values({ sessionId, collectionId: question.collectionId, participantId, questionId: question.id, answer })
							.onConflictDoUpdate({
								target: [responses.sessionId, responses.questionId, responses.participantId],
								// $onUpdate does not run for ON CONFLICT DO UPDATE.
								set: { answer, updatedAt: touchUpdatedAt(responses) },
							})
							.returning({ answer: responses.answer, updatedAt: responses.updatedAt });
						return { answer: answerSchema.parse(stored.answer), updatedAt: stored.updatedAt.toISOString() };
					}),
				closed,
			);
		},

		question(ownerId, sessionId, questionId) {
			return attempt(
				"lookup",
				async () => {
					const [row] = await db
						.select({ ...questionColumns, hasResponses, inUse })
						.from(sessions)
						.innerJoin(questions, eq(questions.collectionId, sessions.collectionId))
						.where(and(ownedSession(ownerId, sessionId), eq(questions.id, questionId)));
					return row && toQuestion(row);
				},
				() => undefined,
			);
		},

		answers(ownerId, sessionId, questionId) {
			return attempt(
				"lookup",
				async () => {
					const rows = await db
						.select({ answer: responses.answer })
						.from(responses)
						.innerJoin(sessions, eq(sessions.id, responses.sessionId))
						.where(and(ownedSession(ownerId, sessionId), eq(responses.questionId, questionId)));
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
