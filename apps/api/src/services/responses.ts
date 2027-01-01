import { and, asc, eq, getTableColumns, inArray, ne, type SQL, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { callPlugin } from "@engageed/plugin-host";
import { AnswerError } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import {
	type AnswerEnvelope,
	type AnswerEvaluation,
	answerEvaluationSchema,
	type AnswerGroup,
	type CurrentQuestionResponse,
	type QuestionEnvelope,
	type QuestionFeedbackEnvelope,
	type ResponseEntry,
	type StudentQuestionEnvelope,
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
import { installedRegistry, type ServerRegistry } from "../registry";
import { ownedCollection } from "./collections";
import type { ParticipantClaims } from "./participant-tokens";
import { driverError, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";
import { hasResponses, inUse, QuestionTypeUnavailableError, StoredQuestionNeedsNewerPluginError, toQuestion } from "./questions";

/** The 400 sentence of an answer whose type is not its question's. */
export const ANSWER_WRONG_TYPE = "That answer does not fit this question.";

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
export type StoredAnswer = { answer: AnswerEnvelope; updatedAt: string; responseId?: string; revision?: number };

/**
 * What a question's results are tallied from (ADR-013): each stored answer
 * with its stored check, and the question's answer groups in the session.
 */
export type StoredAnswers = { entries: ResponseEntry<AnswerEnvelope>[]; groups: AnswerGroup[] };

/**
 * Students' answers (ADR-009). The participant methods trust the claims they
 * are given: the route verifies the participant token first. The instructor
 * methods take the owner's id first and treat another owner's session as one
 * that does not exist. `current`, `submit` and `question` throw
 * `StoredQuestionNeedsNewerPluginError` when the version they would show
 * needs a newer plugin (ADR-016).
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
	 * `ParticipantNotFoundError`, `QuestionClosedError`,
	 * `QuestionTypeUnavailableError` or `AnswerError` (of another type, or
	 * the plugin's own), storing nothing. `answer` has been parsed by its
	 * type's answer schema when that type is installed.
	 */
	submit(claims: ParticipantClaims, questionId: string, answer: AnswerEnvelope): Promise<StoredAnswer>;
	/**
	 * A question of the owner's session's collection, open or not, as the
	 * version the session pins (its head if it pins none); undefined otherwise.
	 * `updatedAt` is then when that version was made. `position`,
	 * `hasResponses` and `inUse` describe the question now: its place, whether
	 * it has been answered in any session and whether it is on screen.
	 */
	question(ownerId: string, sessionId: string, questionId: string): Promise<QuestionEnvelope | undefined>;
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
	contentVersion: questionVersions.contentVersion,
	explanation: questionVersions.explanation,
};

type VersionRow = { type: string; prompt: string; content: unknown; contentVersion: number; explanation: string };

/**
 * The version as the results show it: when it was made stands in for the
 * head's `updatedAt`, so later edits of the head, and the bumps from
 * reordering or hiding, leave a past session's results unchanged.
 */
export const shownVersionColumns = { ...versionColumns, updatedAt: questionVersions.createdAt };

/**
 * Read by its type's plugin, so unvalidated content never reaches a student
 * or a tally. With a version, its type, prompt, content, content version and
 * explanation stand in for the head's; the id stays the head's.
 */
function toStoredQuestion(
	registry: ServerRegistry,
	row: typeof questions.$inferSelect,
	version?: VersionRow | null,
): QuestionEnvelope {
	// Placeholders: neither the student view nor the answer check reads hasResponses or inUse.
	return toQuestion({ ...row, ...version, hasResponses: false, inUse: false }, registry);
}

/** A type's own fields of an answer, without its `type`, as a plugin's functions take them. */
function withoutType({ type: _type, ...fields }: AnswerEnvelope): Record<string, unknown> {
	return fields;
}

/** The pin of the session's question: joins session_questions and its version to a question in the query. */
const pinOf = (sessionId: AnyPgColumn | string) =>
	and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questions.id));

/**
 * A stored answer, parsed by its type's plugin, or undefined when it no
 * longer parses or its type is not installed (its value is never logged).
 */
function toAnswer(registry: ServerRegistry, value: unknown): AnswerEnvelope | undefined {
	const parsed = registry.parseAnswer(value);
	return parsed.status === "ok" ? parsed.value : undefined;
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

export type ResponseStoreOptions = {
	/** The installed plugins; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
	/** Receives a line for the server log when a plugin's student content is refused; standard error when left out. */
	log?: (message: string) => void;
};

/** Where in a value its schema went wrong, by path only: a message may quote the value. */
function issuePaths(issues: readonly { path: readonly PropertyKey[] }[]): string {
	const paths = issues.map((issue) => (issue.path.length === 0 ? "(the content itself)" : issue.path.map(String).join(".")));
	return [...new Set(paths)].join(", ");
}

/**
 * The question on screen as a student sees it: its plugin's student
 * content, parsed with the plugin's own `studentContent` schema, so what
 * reaches the student is only what that schema lists (ADR-011, ADR-015).
 * When the schema refuses it, `log` gets a line naming the plugin and where
 * the content went wrong, never the content, and the question is treated as
 * one whose type is not installed: `QuestionTypeUnavailableError`.
 */
export function toStudentQuestion(
	plugin: ServerQuestionPlugin,
	shown: QuestionEnvelope,
	log: (message: string) => void,
): StudentQuestionEnvelope {
	const parsed = callPlugin(shown.type, "preparing a question for students", () =>
		plugin.shared.schemas.studentContent.safeParse(plugin.server.toStudentContent(shown.content)),
	);
	if (!parsed.success) {
		log(
			`${STORE}: the question type plugin ${plugin.manifest.id} gave student content its studentContent schema refuses ` +
				`(at ${issuePaths(parsed.error.issues)}); the question was not sent`,
		);
		throw new QuestionTypeUnavailableError();
	}
	return { id: shown.id, type: shown.type, prompt: shown.prompt, content: parsed.data };
}

export function createResponseStore(
	db: Db,
	{ registry = installedRegistry(), log = (message) => console.error(message) }: ResponseStoreOptions = {},
): ResponseStore {
	/** The plugin of the question's type, or `QuestionTypeUnavailableError` (ADR-015). */
	function pluginOf(question: QuestionEnvelope) {
		const plugin = registry.plugin(question.type);
		if (plugin === undefined) {
			throw new QuestionTypeUnavailableError();
		}
		return plugin;
	}

	/** `run`, with a malformed id as `onMalformed` and every unexpected failure safe to log (or a 503). */
	async function attempt<T>(operation: string, run: () => Promise<T>, onMalformed: () => T): Promise<T> {
		try {
			return await run();
		} catch (error) {
			if (
				error instanceof QuestionClosedError ||
				error instanceof ParticipantNotFoundError ||
				error instanceof AnswerError ||
				error instanceof QuestionTypeUnavailableError ||
				error instanceof StoredQuestionNeedsNewerPluginError
			) {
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
					const shown = toStoredQuestion(registry, row.question, row.version);
					const plugin = pluginOf(shown);
					const answer = row.answer === null ? null : (toAnswer(registry, row.answer) ?? null);
					// Still shown once closed (ADR-011); feedback only while its answer is
					// revealed, from the pinned version, explanation included.
					const revealed = row.questionClosed && row.answerRevealed;
					let feedback: QuestionFeedbackEnvelope | null = null;
					if (revealed) {
						// From the stored check and the groups, never a checker (ADR-013).
						const evaluation = answer === null ? null : toEvaluation(row.evaluation);
						const groups = await pinnedGroups(and(eq(sessions.id, sessionId), eq(answerGroups.questionId, shown.id)));
						const given = callPlugin(shown.type, "preparing feedback", () => registry.feedbackFor(shown, answer, evaluation, groups));
						if (given.status !== "ok") {
							throw new QuestionTypeUnavailableError();
						}
						feedback = { ...given.value, explanation: shown.explanation };
					}
					// Never anything that says which answer is correct.
					const question = toStudentQuestion(plugin, shown, log);
					return {
						question,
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
						const shown = toStoredQuestion(registry, question, pinned.version);
						const plugin = pluginOf(shown);
						if (answer.type !== shown.type) {
							throw new AnswerError(ANSWER_WRONG_TYPE);
						}
						callPlugin(shown.type, "checking an answer", () => plugin.server.validateAnswer(shown.content, withoutType(answer)), AnswerError);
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
						const storedAnswer = toAnswer(registry, stored.answer);
						if (storedAnswer === undefined) {
							throw new Error(`${STORE}: an answer just stored does not read back`);
						}
						return {
							answer: storedAnswer,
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
					return toQuestion({ ...row.question, ...row.version, hasResponses: row.hasResponses, inUse: row.inUse }, registry);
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
						.where(and(ownedSession(ownerId, sessionId), eq(responses.questionId, questionId)))
						// Oldest first, and by id among answers stored at the same instant, as
						// the worker's push reads them, so a summariser that keeps the first
						// spelling of equal answers tallies the read and the push alike.
						.orderBy(asc(responses.createdAt), asc(responses.id));
					// The groups after the answers: a check is written after the group it
					// names, so every group a check read here names is found.
					const groups = await pinnedGroups(and(ownedSession(ownerId, sessionId), eq(answerGroups.questionId, questionId)));
					const entries: ResponseEntry<AnswerEnvelope>[] = [];
					for (const row of rows) {
						const answer = toAnswer(registry, row.answer);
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
