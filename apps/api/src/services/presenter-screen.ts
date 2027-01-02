import { and, count, eq, exists, getTableColumns, isNull, ne, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { PluginFailedError } from "@engageed/plugin-host";
import {
	type PresenterQuestionView,
	type PresenterScreen,
	presenterScreenSchema,
	type PresenterUnavailableReason,
	type QuestionEnvelope,
	type QuestionResultsEnvelope,
} from "@engageed/shared";
import { collections, questions, questionVersions, responses, schema, sessionPresenters, sessionQuestions, sessions } from "@engageed/db";
import type { ServerRegistry } from "../registry";
import { driverError, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";
import { tallyQuestionResults } from "./question-results";
import { hasResponses, inUse, needsNewerPlugin, QuestionTypeUnavailableError, StoredQuestionInvalidError, toQuestion } from "./questions";
import { createResponseStore, shownVersionColumns, toStudentQuestion } from "./responses";
import type { ResultsQueue } from "./results-queue";

/**
 * Whose screens a caller may read: the signed-in instructor's own sessions,
 * or the one session a paired projector's row names while it is not revoked
 * (ADR-017). Either is checked in the query that reads the screen.
 */
export type PresenterScreenScope = { ownerId: string } | { presenterId: string };

export type PresenterScreenServiceOptions = {
	/** The installed plugins. */
	registry: ServerRegistry;
	/** The results' version (ADR-009), as the results route reads it. */
	resultsQueue: ResultsQueue;
	/** Receives a line naming the plugin, never the content, when a question cannot be shown. */
	log: (message: string) => void;
};

/**
 * What a projector shows of a live session (ADR-017), the same whoever
 * reads it.
 */
export type PresenterScreenService = {
	/**
	 * The session's screen, as `presenterScreenSchema` parses it, or
	 * undefined when the scope holds no such session: another instructor's,
	 * an unknown id or one that is not a UUID.
	 */
	screen(sessionId: string, scope: PresenterScreenScope): Promise<PresenterScreen | undefined>;
};

const STORE = "presenter-screen";

type Db = NodePgDatabase<typeof schema>;

/** The session `sessionId` when the scope may read it, in a WHERE that authorises itself. */
function sessionInScope(scope: PresenterScreenScope, sessionId: string): SQL | undefined {
	if ("presenterId" in scope) {
		return and(eq(sessions.id, sessionId), ne(sessions.status, "draft"), pairedWith(scope.presenterId));
	}
	return and(
		eq(sessions.id, sessionId),
		eq(sessions.ownerId, scope.ownerId),
		eq(collections.ownerId, scope.ownerId),
		ne(sessions.status, "draft"),
	);
}

/** The projector's row is of the session being read, and has not been revoked. */
function pairedWith(presenterId: string): SQL {
	return exists(
		new QueryBuilder()
			.select({ id: sessionPresenters.id })
			.from(sessionPresenters)
			.where(and(eq(sessionPresenters.id, presenterId), eq(sessionPresenters.sessionId, sessions.id), isNull(sessionPresenters.revokedAt))),
	);
}

const isMalformedId = (error: unknown) => driverError(error).code === INVALID_TEXT_REPRESENTATION;

const unavailable = (reason: PresenterUnavailableReason, prompt: string): PresenterQuestionView => ({
	kind: "unavailable",
	reason,
	prompt,
});

export function createPresenterScreenService(db: Db, { registry, resultsQueue, log }: PresenterScreenServiceOptions): PresenterScreenService {
	const answers = createResponseStore(db, { registry, log });

	/** The session with its question on screen, as the version the session pinned (ADR-010); undefined outside the scope. */
	async function read(sessionId: string, scope: PresenterScreenScope) {
		try {
			const [row] = await db
				.select({
					session: getTableColumns(sessions),
					collectionTitle: collections.title,
					question: getTableColumns(questions),
					version: shownVersionColumns,
					hasResponses,
					inUse,
				})
				.from(sessions)
				.innerJoin(collections, eq(collections.id, sessions.collectionId))
				.leftJoin(
					questions,
					and(eq(sessions.status, "live"), eq(questions.id, sessions.currentQuestionId), eq(questions.collectionId, sessions.collectionId)),
				)
				.leftJoin(sessionQuestions, and(eq(sessionQuestions.sessionId, sessions.id), eq(sessionQuestions.questionId, questions.id)))
				.leftJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
				.where(sessionInScope(scope, sessionId));
			return row;
		} catch (error) {
			if (isMalformedId(error)) {
				return undefined;
			}
			throw queryFailure(STORE, "lookup", error);
		}
	}

	/** The students who have answered the question in the session: one stored answer each. */
	async function responseCount(sessionId: string, questionId: string): Promise<number> {
		try {
			const [row] = await db
				.select({ value: count() })
				.from(responses)
				.where(and(eq(responses.sessionId, sessionId), eq(responses.questionId, questionId)));
			return row?.value ?? 0;
		} catch (error) {
			throw queryFailure(STORE, "count", error);
		}
	}

	/**
	 * How the projector may show the question: as students see it, whole
	 * once `whole`, or only its prompt with why. Never a thrown error for
	 * content or a plugin that fails: a line for the log instead.
	 */
	function viewOf(shown: QuestionEnvelope | undefined, prompt: string, whole: boolean, revealed: boolean): PresenterQuestionView {
		if (shown === undefined) {
			return unavailable("unreadable", prompt);
		}
		const plugin = registry.plugin(shown.type);
		if (plugin === undefined) {
			return unavailable("notInstalled", prompt);
		}
		if (whole) {
			return { kind: "full", question: { ...shown, explanation: revealed ? shown.explanation : "" } };
		}
		try {
			return { kind: "student", question: toStudentQuestion(plugin, shown, log) };
		} catch (error) {
			if (error instanceof QuestionTypeUnavailableError) {
				return unavailable("unreadable", prompt);
			}
			if (error instanceof PluginFailedError) {
				log(`${STORE}: ${error.message}; the question was not shown`);
				return unavailable("unreadable", prompt);
			}
			throw error;
		}
	}

	/** The question's results, or null when its plugin cannot tally them; a failing plugin gets a line in the log. */
	async function resultsOf(ownerId: string, sessionId: string, shown: QuestionEnvelope): Promise<QuestionResultsEnvelope | null> {
		try {
			return (await tallyQuestionResults({ registry, responses: answers, resultsQueue }, ownerId, sessionId, shown)) ?? null;
		} catch (error) {
			if (error instanceof PluginFailedError) {
				log(`${STORE}: ${error.message}; the results were not shown`);
				return null;
			}
			throw error;
		}
	}

	type ScreenRow = NonNullable<Awaited<ReturnType<typeof read>>>;

	/** The question on screen, or null when there is none. */
	async function questionOnScreen({ session, question, version, ...now }: ScreenRow): Promise<PresenterScreen["question"]> {
		// An open question is always pinned: the open writes the pin.
		if (question === null || version === null) {
			return null;
		}
		const stored = { ...question, ...version, hasResponses: now.hasResponses, inUse: now.inUse };
		let view: PresenterQuestionView;
		let shown: QuestionEnvelope | undefined;
		if (needsNewerPlugin(registry, stored.type, stored.contentVersion)) {
			view = unavailable("needsNewerPlugin", stored.prompt);
		} else {
			try {
				shown = toQuestion(stored, registry);
			} catch (error) {
				if (!(error instanceof StoredQuestionInvalidError)) {
					throw error;
				}
				// The message names the question and where it failed, never the content.
				log(`${STORE}: ${error.message}; the question was not shown`);
			}
			view = viewOf(shown, stored.prompt, session.resultsShown || session.answerRevealed, session.answerRevealed);
		}
		const results =
			session.resultsShown && view.kind !== "unavailable" && shown !== undefined ? await resultsOf(session.ownerId, session.id, shown) : null;
		return {
			id: stored.id,
			number: stored.position + 1,
			phase: session.questionClosed ? "closed" : "open",
			answerRevealed: session.answerRevealed,
			resultsShown: session.resultsShown,
			responseCount: await responseCount(session.id, stored.id),
			view,
			results,
		};
	}

	return {
		async screen(sessionId, scope) {
			const row = await read(sessionId, scope);
			if (row === undefined) {
				return undefined;
			}
			const { session } = row;
			return presenterScreenSchema.parse({
				sessionId: session.id,
				status: session.status,
				joinCode: session.joinCode,
				collectionTitle: row.collectionTitle,
				updatedAt: session.updatedAt.toISOString(),
				question: await questionOnScreen(row),
			});
		},
	};
}
