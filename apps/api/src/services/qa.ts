import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { type OwnQaQuestion, QA_MAX_PER_SESSION, type QaQuestion } from "@engageed/shared";
import { audienceQuestions, participants, schema, sessions } from "@engageed/db";
import { ownedCollection } from "./collections";
import type { ParticipantClaims } from "./participant-tokens";
import { FOREIGN_KEY_VIOLATION, driverError, queryFailure } from "./pg-errors";
import { ParticipantNotFoundError } from "./responses";
import { isQaOpen } from "./session-qa";

/** Asking while the session's Q&A is not open, or withdrawing once the session has ended. */
export class QaClosedError extends Error {
	constructor() {
		super("questions are closed");
		this.name = "QaClosedError";
	}
}

/** Asking once the session holds `QA_MAX_PER_SESSION` questions. */
export class QaSessionFullError extends Error {
	constructor() {
		super("the session holds as many questions as it may");
		this.name = "QaSessionFullError";
	}
}

/** Withdrawing a question that is not one of this participant's in this session. */
export class QaQuestionNotFoundError extends Error {
	constructor() {
		super("audience question not found");
		this.name = "QaQuestionNotFoundError";
	}
}

/** What asking needs to know before it counts against the limit. */
export type QaAskingState = { open: boolean; perMinute: number };

/**
 * Every session's audience questions (F18). The store trusts the claims it is
 * given: the route verifies the participant token before calling it. Every
 * failure of Postgres rejects with `DependencyUnavailableError` or an error
 * that is safe to log.
 */
export type QaStore = {
	/** Whether the participant's session's Q&A is open, and its limit; undefined if the participant is gone. */
	askingState(claims: ParticipantClaims): Promise<QaAskingState | undefined>;
	/**
	 * Stores a question, as the instructor sees it. One transaction that
	 * locks the session row first, so the open check and the session's cap
	 * hold against every other ask, a change of the settings and the end.
	 * Throws `ParticipantNotFoundError`, `QaClosedError` or `QaSessionFullError`.
	 */
	ask(claims: ParticipantClaims, text: string): Promise<QaQuestion>;
	/**
	 * Deletes one of the participant's questions in their session, until the
	 * session ends. Throws `ParticipantNotFoundError`, `QaClosedError` or
	 * `QaQuestionNotFoundError`.
	 */
	withdraw(claims: ParticipantClaims, questionId: string): Promise<void>;
	/** The participant's questions in their session, oldest first; undefined if the participant is gone. */
	own(claims: ParticipantClaims): Promise<OwnQaQuestion[] | undefined>;
	/** The session's questions, oldest first then by id; undefined unless it is a session of the owner's that has started. */
	forSession(ownerId: string, sessionId: string): Promise<QaQuestion[] | undefined>;
};

const STORE = "qa";

type Db = NodePgDatabase<typeof schema>;

const questionColumns = {
	id: audienceQuestions.id,
	text: audienceQuestions.text,
	createdAt: audienceQuestions.createdAt,
	questionId: audienceQuestions.questionId,
};

type QuestionRow = { id: string; text: string; createdAt: Date; questionId: string | null };

function toQaQuestion(row: QuestionRow): QaQuestion {
	return { id: row.id, text: row.text, askedAt: row.createdAt.toISOString(), questionId: row.questionId };
}

function toOwnQaQuestion(row: QuestionRow): OwnQaQuestion {
	return { id: row.id, text: row.text, askedAt: row.createdAt.toISOString() };
}

const oldestFirst = [asc(audienceQuestions.createdAt), asc(audienceQuestions.id)];

/** The participant of the claims, in the session the claims name. */
const claimedParticipant = ({ participantId, sessionId }: ParticipantClaims) =>
	and(eq(participants.id, participantId), eq(participants.sessionId, sessionId));

export function createQaStore(db: Db): QaStore {
	async function attempt<Result>(operation: string, run: () => Promise<Result>): Promise<Result> {
		try {
			return await run();
		} catch (error) {
			if (
				error instanceof ParticipantNotFoundError ||
				error instanceof QaClosedError ||
				error instanceof QaSessionFullError ||
				error instanceof QaQuestionNotFoundError
			) {
				throw error;
			}
			// The participant went between the lock and the insert.
			if (driverError(error).code === FOREIGN_KEY_VIOLATION) {
				throw new ParticipantNotFoundError();
			}
			throw queryFailure(STORE, operation, error);
		}
	}

	return {
		askingState(claims) {
			return attempt("asking state", async () => {
				const [row] = await db
					.select({ status: sessions.status, qaEnabled: sessions.qaEnabled, qaPerMinute: sessions.qaPerMinute })
					.from(participants)
					.innerJoin(sessions, eq(sessions.id, participants.sessionId))
					.where(claimedParticipant(claims));
				if (!row) {
					return undefined;
				}
				return { open: isQaOpen({ status: row.status, qa: { enabled: row.qaEnabled } }), perMinute: row.qaPerMinute };
			});
		},

		ask(claims, text) {
			return attempt("ask", () =>
				db.transaction(async (tx) => {
					// NO KEY UPDATE: asks in one session wait for each other, and for an
					// end or a change of the settings, but not for joins or answers.
					const [session] = await tx
						.select({ status: sessions.status, qaEnabled: sessions.qaEnabled })
						.from(sessions)
						.innerJoin(participants, eq(participants.sessionId, sessions.id))
						.where(claimedParticipant(claims))
						.for("no key update", { of: sessions });
					if (!session) {
						throw new ParticipantNotFoundError();
					}
					if (!isQaOpen({ status: session.status, qa: { enabled: session.qaEnabled } })) {
						throw new QaClosedError();
					}
					const [held] = await tx
						.select({ total: count() })
						.from(audienceQuestions)
						.where(eq(audienceQuestions.sessionId, claims.sessionId));
					if (held.total >= QA_MAX_PER_SESSION) {
						throw new QaSessionFullError();
					}
					// Timed now, under the lock, not at the transaction's start: an ask
					// that waited for another is then always asked after it.
					const [stored] = await tx
						.insert(audienceQuestions)
						.values({
							sessionId: claims.sessionId,
							participantId: claims.participantId,
							text,
							createdAt: sql`clock_timestamp()`,
						})
						.returning(questionColumns);
					return toQaQuestion(stored);
				}),
			);
		},

		withdraw(claims, questionId) {
			return attempt("withdraw", () =>
				db.transaction(async (tx) => {
					// FOR SHARE: an end waits for the withdrawal, or the withdrawal sees it ended.
					const [session] = await tx
						.select({ status: sessions.status })
						.from(sessions)
						.innerJoin(participants, eq(participants.sessionId, sessions.id))
						.where(claimedParticipant(claims))
						.for("share", { of: sessions });
					if (!session) {
						throw new ParticipantNotFoundError();
					}
					if (session.status !== "live") {
						throw new QaClosedError();
					}
					const withdrawn = await tx
						.delete(audienceQuestions)
						.where(
							and(
								eq(audienceQuestions.id, questionId),
								eq(audienceQuestions.participantId, claims.participantId),
								eq(audienceQuestions.sessionId, claims.sessionId),
							),
						)
						.returning({ id: audienceQuestions.id });
					if (withdrawn.length === 0) {
						throw new QaQuestionNotFoundError();
					}
				}),
			);
		},

		own(claims) {
			return attempt("own", async () => {
				const rows = await db
					.select({ question: questionColumns })
					.from(participants)
					.innerJoin(sessions, eq(sessions.id, participants.sessionId))
					.leftJoin(
						audienceQuestions,
						and(
							eq(audienceQuestions.participantId, participants.id),
							eq(audienceQuestions.sessionId, participants.sessionId),
						),
					)
					.where(and(claimedParticipant(claims), inArray(sessions.status, ["live", "ended"])))
					.orderBy(...oldestFirst);
				if (rows.length === 0) {
					return undefined;
				}
				return rows.flatMap(({ question }) => (question === null ? [] : [toOwnQaQuestion(question)]));
			});
		},

		forSession(ownerId, sessionId) {
			return attempt("list", async () => {
				const rows = await db
					.select({ question: questionColumns })
					.from(sessions)
					.leftJoin(audienceQuestions, eq(audienceQuestions.sessionId, sessions.id))
					.where(
						and(
							eq(sessions.id, sessionId),
							eq(sessions.ownerId, ownerId),
							ne(sessions.status, "draft"),
							ownedCollection(ownerId, sessions.collectionId),
						),
					)
					.orderBy(...oldestFirst);
				if (rows.length === 0) {
					return undefined;
				}
				return rows.flatMap(({ question }) => (question === null ? [] : [toQaQuestion(question)]));
			});
		},
	};
}
