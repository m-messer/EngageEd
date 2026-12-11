import { and, asc, eq, getTableColumns, inArray, ne, type SQL, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
	type Answer,
	type AnswerEvaluation,
	answerEvaluationSchema,
	type AnswerGroup,
	answerSchema,
	type CurrentQuestionResponse,
	feedbackFor,
	type Question,
	type ResponseEntry,
} from "@engageed/shared";
import {
	answerGroups,
	participants,
	questions,
	questionVersions,
	responses,
	schema,
	sessionQuestions,
	sessions,
	touchUpdatedAt,
} from "@engageed/db";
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

/**
 * What `submit` stored. `responseId` and `revision` name the stored answer
 * for its check (ADR-013); they stay on the server.
 */
export type StoredAnswer = { answer: Answer; updatedAt: string; responseId?: string; revision?: number };

/**
 * What a question's results are tallied from (ADR-013): each stored answer
 * with its stored check, and the question's answer groups in the session.
 */
export type StoredAnswers = { entries: ResponseEntry<Answer>[]; groups: AnswerGroup[] };

/**
 * Students' answers (ADR-009). The participant methods trust the claims they
 * are given: the route verifies the participant token first. The instructor
 * methods take the owner's id first and treat another owner's session as one
 * that does not exist.
 */
export type ResponseStore = {
	/**
	 * The question on screen, open or closed, as the participant sees it (the
	 * version the session pins), their answer to it and, only while it is
	 * closed and its answer revealed, their feedback from that version
	 * (ADR-011); undefined if the participant is gone.
	 */
	current(claims: ParticipantClaims): Promise<CurrentQuestionResponse | undefined>;
	/**
	 * Stores the participant's answer to `questionId`, checked against and
	 * recorded on the version the session pins, replacing any earlier one, in
	 * one transaction that holds the session row FOR SHARE, so a close
	 * racing it either waits for the commit or makes it throw. Throws
	 * `ParticipantNotFoundError`, `QuestionClosedError` or the type's
	 * `AnswerError`, storing nothing.
	 */
	submit(claims: ParticipantClaims, questionId: string, answer: Answer): Promise<StoredAnswer>;
	/**
	 * A question of the owner's session's collection, open or not, as the
	 * version the session pins (its head if it pins none); undefined otherwise.
	 * `updatedAt` is then when that version was made. `position`,
	 * `hasResponses` and `inUse` describe the question now: its place, whether
	 * it has been answered in any session and whether it is on screen.
	 */
	question(ownerId: string, sessionId: string, questionId: string): Promise<Question | undefined>;
	/**
	 * The stored answers to that question in the owner's session, each with
	 * its stored check, and the question's answer groups on the version the
	 * session pins, in position order (both empty if it is not theirs). An
	 * answer that no longer parses is left out; a check that no longer parses
	 * counts as one that failed.
	 */
	answers(ownerId: string, sessionId: string, questionId: string): Promise<StoredAnswers>;
};

const STORE = "responses";

type Db = NodePgDatabase<typeof schema>;

/** Every column of a question, which `toStoredQuestion` reads. */
const questionColumns = getTableColumns(questions);

/**
 * What a pinned version replaces in the question's head (ADR-010). Never
 * `revealOnClose`, which is not versioned (ADR-011), so it stays the head's.
 */
const versionColumns = {
	type: questionVersions.type,
	prompt: questionVersions.prompt,
	content: questionVersions.content,
	explanation: questionVersions.explanation,
};

type VersionRow = { type: string; prompt: string; content: unknown; explanation: string };

/**
 * The version as the results show it: when it was made stands in for the
 * head's `updatedAt`, so later edits of the head, and the bumps from
 * reordering or hiding, leave a past session's results unchanged.
 */
const shownVersionColumns = { ...versionColumns, updatedAt: questionVersions.createdAt };

/**
 * Checked with the shared stored schema, so unvalidated content never reaches
 * a student or a tally. With a version, its type, prompt, content and
 * explanation stand in for the head's; the id stays the head's.
 */
function toStoredQuestion(row: typeof questions.$inferSelect, version?: VersionRow | null): Question {
	// Placeholders: neither the student view nor the answer check reads hasResponses or inUse.
	return toQuestion({ ...row, ...version, hasResponses: false, inUse: false });
}

/** The pin of the session's question: joins session_questions and its version to a question in the query. */
const pinOf = (sessionId: AnyPgColumn | string) =>
	and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questions.id));

/** A stored answer, or undefined when it no longer parses (its value is never logged). */
function toAnswer(value: unknown): Answer | undefined {
	const parsed = answerSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/** What a stored check that no longer parses counts as: one that could not give a verdict (ADR-013). */
const UNREADABLE_EVALUATION: AnswerEvaluation = { status: "failed", reason: "rejected" };

/**
 * A stored check: null while the answer has not been checked, and a failed
 * check when it no longer parses, so the answer shows as "could not check"
 * and never stays checking. Its value is never logged.
 */
function toEvaluation(value: unknown): AnswerEvaluation | null {
	if (value === null) {
		return null;
	}
	const parsed = answerEvaluationSchema.safeParse(value);
	return parsed.success ? parsed.data : UNREADABLE_EVALUATION;
}

/** The columns of an answer group as the pure functions read it. */
const groupColumns = {
	id: answerGroups.id,
	position: answerGroups.position,
	canonical: answerGroups.canonical,
	correct: answerGroups.correct,
};

/** Ties an answer group to the version its session pins for its question (ADR-010, ADR-013). */
const groupOnPin = and(
	eq(sessionQuestions.sessionId, answerGroups.sessionId),
	eq(sessionQuestions.questionId, answerGroups.questionId),
	eq(sessionQuestions.questionVersionId, answerGroups.questionVersionId),
);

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

	/**
	 * The answer groups on the version their session pins, joined to their
	 * session, that match `condition`, in position order.
	 */
	const pinnedGroups = (condition: SQL | undefined): Promise<AnswerGroup[]> =>
		db
			.select(groupColumns)
			.from(answerGroups)
			.innerJoin(sessionQuestions, groupOnPin)
			.innerJoin(sessions, eq(sessions.id, answerGroups.sessionId))
			.where(condition)
			.orderBy(asc(answerGroups.position));

	return {
		current({ participantId, sessionId }) {
			return attempt(
				"lookup",
				async () => {
					const [row] = await db
						.select({
							question: questionColumns,
							version: versionColumns,
							answer: responses.answer,
							evaluation: responses.evaluation,
							questionClosed: sessions.questionClosed,
							answerRevealed: sessions.answerRevealed,
						})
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
						.leftJoin(sessionQuestions, pinOf(sessions.id))
						.leftJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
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
					// An open question is always pinned: the open writes the pin.
					if (row.question === null || row.version === null) {
						return { question: null, phase: null, answer: null, feedback: null };
					}
					const shown = toStoredQuestion(row.question, row.version);
					const answer = row.answer === null ? null : (toAnswer(row.answer) ?? null);
					// Still shown once closed (ADR-011); feedback only while its answer is
					// revealed, from the pinned version, explanation included.
					const revealed = row.questionClosed && row.answerRevealed;
					let feedback = null;
					if (revealed) {
						// From the stored check and the groups, never a checker (ADR-013).
						const evaluation = answer === null ? null : toEvaluation(row.evaluation);
						const groups = await pinnedGroups(and(eq(sessions.id, sessionId), eq(answerGroups.questionId, shown.id)));
						feedback = { ...feedbackFor(shown, answer, evaluation, groups), explanation: shown.explanation };
					}
					return {
						question: toStudentQuestion(shown),
						phase: row.questionClosed ? "closed" : "open",
						answer,
						feedback,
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
						// the WHERE against the changed row and this finds nothing. A
						// closed question on screen takes no answers (ADR-011).
						const [open] = await tx
							.select({ id: sessions.id })
							.from(sessions)
							.where(
								and(
									eq(sessions.id, sessionId),
									eq(sessions.status, "live"),
									eq(sessions.currentQuestionId, questionId),
									eq(sessions.questionClosed, false),
								),
							)
							.for("share");
						if (!open) {
							throw new QuestionClosedError();
						}
						// The pin in a statement of its own, so it is read after any open
						// this waited for, which may have moved it. Only an open moves a
						// pin, and it waits for this commit, so this is the version until then.
						const [pinned] = await tx
							.select({ question: questionColumns, version: versionColumns, questionVersionId: questionVersions.id })
							.from(questions)
							.innerJoin(sessionQuestions, pinOf(sessionId))
							.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
							.where(eq(questions.id, questionId));
						if (!pinned) {
							throw new QuestionClosedError();
						}
						const { question, questionVersionId } = pinned;
						validateAnswer(toStoredQuestion(question, pinned.version), answer);
						const [stored] = await tx
							.insert(responses)
							.values({
								sessionId,
								collectionId: question.collectionId,
								participantId,
								questionId: question.id,
								questionVersionId,
								answer,
								answerRevision: 1,
							})
							.onConflictDoUpdate({
								target: [responses.sessionId, responses.questionId, responses.participantId],
								// $onUpdate does not run for ON CONFLICT DO UPDATE. A new answer
								// drops the old one's check and makes any check in flight stale (ADR-013).
								set: {
									answer,
									evaluation: null,
									answerRevision: sql`${responses.answerRevision} + 1`,
									updatedAt: touchUpdatedAt(responses),
								},
							})
							.returning({
								id: responses.id,
								answer: responses.answer,
								answerRevision: responses.answerRevision,
								updatedAt: responses.updatedAt,
							});
						return {
							answer: answerSchema.parse(stored.answer),
							updatedAt: stored.updatedAt.toISOString(),
							responseId: stored.id,
							revision: stored.answerRevision,
						};
					}),
				closed,
			);
		},

		question(ownerId, sessionId, questionId) {
			return attempt(
				"lookup",
				async () => {
					const [row] = await db
						.select({ question: questionColumns, version: shownVersionColumns, hasResponses, inUse })
						.from(sessions)
						.innerJoin(questions, eq(questions.collectionId, sessions.collectionId))
						.leftJoin(sessionQuestions, pinOf(sessions.id))
						.leftJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
						.where(and(ownedSession(ownerId, sessionId), eq(questions.id, questionId)));
					if (!row) {
						return undefined;
					}
					// A question the session has not opened has no answers; its head stands in.
					return toQuestion({ ...row.question, ...row.version, hasResponses: row.hasResponses, inUse: row.inUse });
				},
				() => undefined,
			);
		},

		answers(ownerId, sessionId, questionId) {
			return attempt(
				"lookup",
				async () => {
					const rows = await db
						.select({ answer: responses.answer, evaluation: responses.evaluation })
						.from(responses)
						.innerJoin(sessions, eq(sessions.id, responses.sessionId))
						.where(and(ownedSession(ownerId, sessionId), eq(responses.questionId, questionId)));
					// The groups after the answers: a check is written after the group it
					// names, so every group a check read here names is found.
					const groups = await pinnedGroups(and(ownedSession(ownerId, sessionId), eq(answerGroups.questionId, questionId)));
					const entries: ResponseEntry<Answer>[] = [];
					for (const row of rows) {
						const answer = toAnswer(row.answer);
						if (answer !== undefined) {
							entries.push({ answer, evaluation: toEvaluation(row.evaluation) });
						}
					}
					if (entries.length < rows.length) {
						// Counted, never shown: the answers are students' own words.
						console.warn(`${STORE}: left out ${rows.length - entries.length} stored answer(s) that do not parse`);
					}
					return { entries, groups };
				},
				() => ({ entries: [], groups: [] }),
			);
		},
	};
}
