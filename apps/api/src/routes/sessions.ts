import { Router, type RequestHandler } from "express";
import {
	closeQuestionRequestSchema,
	createPresenterCodeRequestSchema,
	disconnectPresentersRequestSchema,
	endSessionRequestSchema,
	SESSION_SOCKET_ERRORS,
	setAnswerRevealedRequestSchema,
	setCurrentQuestionRequestSchema,
	setResultsShownRequestSchema,
	setSessionQaRequestSchema,
	sessionHistoryQuerySchema,
	startSessionRequestSchema,
	INVALID_SESSION_HISTORY_CURSOR,
	type PresenterCodeResponse,
	type PresenterCountResponse,
	type PresenterScreenResponse,
	type SessionHistoryResponse,
	type SessionQaResponse,
	type SessionQuestionsResponse,
	type SessionPinsResponse,
	type SessionResponse,
	type SessionState,
	QUESTION_TYPE_UNAVAILABLE,
	type QuestionResultsResponse,
} from "@engageed/shared";
import { instructorHandler } from "../middleware/auth";
import { ApiError } from "../middleware/errors";
import { parseBody } from "../middleware/validation";
import { installedRegistry, type ServerRegistry } from "../registry";
import {
	CollectionHasNoQuestionsError,
	InvalidSessionHistoryCursorError,
	NoClosedQuestionError,
	NoOpenQuestionError,
	NoQuestionOnScreenError,
	QuestionNotFoundError,
	SessionEndedError,
	SessionNotFoundError,
	type LiveSessionStore,
} from "../services/live-sessions";
import { CollectionNotFoundError } from "../services/collections";
import type { PresenterScreenService } from "../services/presenter-screen";
import type { PresenterStore } from "../services/presenters";
import { tallyQuestionResults } from "../services/question-results";
import type { QaStore } from "../services/qa";
import { QuestionTypeUnavailableError } from "../services/questions";
import type { ResponseStore } from "../services/responses";
import type { ResultsQueue } from "../services/results-queue";
import { collectionIdParam, toCollectionApiError } from "./collections";
import { QUESTION_NOT_FOUND } from "./questions";

export const SESSION_NOT_FOUND = SESSION_SOCKET_ERRORS.sessionNotFound;
export const SESSION_ENDED = "This session has ended.";
export const COLLECTION_HAS_NO_QUESTIONS = "Add a question before starting a session.";
export const NO_OPEN_QUESTION = "There is no open question to close.";
export const NO_CLOSED_QUESTION = "There is no closed question to reveal.";
export const QUESTION_NOT_ON_SCREEN = "That question is no longer on screen.";

/** Told about every change to a session made through these routes (Socket.IO, see realtime.ts). */
export type SessionEvents = {
	sessionChanged(state: SessionState): void;
	/**
	 * Tells the sockets of these paired projectors' rows that they are
	 * disconnected, on every replica, then drops them (ADR-017). Never throws.
	 */
	presentersDisconnected?(presenterIds: string[]): void;
};

type CollectionParams = { collectionId: string };
type SessionParams = { sessionId: string };
type ResultsParams = SessionParams & { questionId: string };

/** The one answer for "not yours", "does not exist" and "not even a UUID". */
function sessionNotFound(): ApiError {
	return new ApiError(404, SESSION_NOT_FOUND);
}

/** The session id from the route, or the 404 if it cannot be one. */
function sessionIdParam(value: string): string {
	try {
		return collectionIdParam(value);
	} catch {
		throw sessionNotFound();
	}
}

function toSessionApiError(error: unknown): unknown {
	if (error instanceof SessionNotFoundError) {
		return sessionNotFound();
	}
	if (error instanceof SessionEndedError) {
		return new ApiError(409, SESSION_ENDED);
	}
	if (error instanceof QuestionNotFoundError) {
		return new ApiError(404, QUESTION_NOT_FOUND);
	}
	if (error instanceof NoOpenQuestionError) {
		return new ApiError(409, NO_OPEN_QUESTION);
	}
	if (error instanceof NoClosedQuestionError) {
		return new ApiError(409, NO_CLOSED_QUESTION);
	}
	if (error instanceof NoQuestionOnScreenError) {
		return new ApiError(409, QUESTION_NOT_ON_SCREEN);
	}
	if (error instanceof CollectionHasNoQuestionsError) {
		return new ApiError(409, COLLECTION_HAS_NO_QUESTIONS);
	}
	if (error instanceof QuestionTypeUnavailableError) {
		return new ApiError(409, QUESTION_TYPE_UNAVAILABLE);
	}
	if (error instanceof InvalidSessionHistoryCursorError) {
		return new ApiError(400, INVALID_SESSION_HISTORY_CURSOR);
	}
	return toCollectionApiError(error);
}

/** Answers are one instructor's data; no shared cache may keep them. */
const noStore: RequestHandler = (_req, res, next) => {
	res.set("Cache-Control", "no-store");
	next();
};

/**
 * `POST /api/collections/:collectionId/sessions`: starts a session of one of
 * the signed-in instructor's collections (201), or answers the one already
 * live (200). Mount it at that path; it reads `collectionId` from the parent.
 */
export function createCollectionSessionsRouter({ sessions }: { sessions: LiveSessionStore }): Router {
	const router = Router({ mergeParams: true });
	router.use(noStore);

	router.get(
		"/",
		instructorHandler<CollectionParams>(async (req, res) => {
			const collectionId = collectionIdParam(req.params.collectionId);
			const query = sessionHistoryQuerySchema.safeParse(req.query);
			if (!query.success) {
				// Ownership first, so a collection that is not theirs says 404 whatever the query.
				if (!(await sessions.ownsCollection(req.instructor.id, collectionId))) {
					throw toCollectionApiError(new CollectionNotFoundError());
				}
				throw new ApiError(400, query.error.issues[0]?.message ?? "Invalid request.");
			}
			let page;
			try {
				page = await sessions.history(req.instructor.id, collectionId, query.data.cursor);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json(page satisfies SessionHistoryResponse);
		}),
	);

	router.post(
		"/",
		instructorHandler<CollectionParams>(async (req, res) => {
			const collectionId = collectionIdParam(req.params.collectionId);
			parseBody(startSessionRequestSchema, req);
			let started;
			try {
				started = await sessions.start(req.instructor.id, collectionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(started.created ? 201 : 200).json({ session: started.session } satisfies SessionResponse);
		}),
	);

	return router;
}

export type SessionsRouterOptions = {
	sessions: LiveSessionStore;
	events: SessionEvents;
	/** The questions and answers the results route tallies. */
	responses: ResponseStore;
	/** The results' version (ADR-009). */
	resultsQueue: ResultsQueue;
	/** The installed plugins; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
	/** What a projector shows (ADR-017); the screen route answers 404 without it. */
	screens?: PresenterScreenService;
	/** Pairing codes for projectors and their disconnecting (ADR-017); those routes answer 404 without it. */
	presenters?: PresenterStore;
	/**
	 * Every session's audience questions (F18). The app always passes it;
	 * only tests of the other routes leave it out, and the Q&A list without
	 * it is a 500.
	 */
	qa?: QaStore;
};

/**
 * `/api/sessions`: read, open, close, reveal the answers of and clear questions of, switch Q&A on or off in, and end the signed-in
 * instructor's sessions, and read a question's results, the session's
 * pins and its audience questions. After each change it tells `events`, which tells everyone watching
 * (from whichever replica).
 */
export function createSessionsRouter({
	sessions,
	events,
	responses,
	resultsQueue,
	registry = installedRegistry(),
	screens,
	presenters,
	qa,
}: SessionsRouterOptions): Router {
	const router = Router();
	router.use(noStore);

	router.get(
		"/:sessionId",
		instructorHandler<SessionParams>(async (req, res) => {
			const session = await sessions.get(req.instructor.id, sessionIdParam(req.params.sessionId));
			if (!session) {
				throw sessionNotFound();
			}
			res.status(200).json({ session } satisfies SessionResponse);
		}),
	);

	router.get(
		"/:sessionId/screen",
		instructorHandler<SessionParams>(async (req, res) => {
			const sessionId = sessionIdParam(req.params.sessionId);
			const screen = await screens?.screen(sessionId, { ownerId: req.instructor.id });
			if (screen === undefined) {
				throw sessionNotFound();
			}
			res.status(200).json({ screen } satisfies PresenterScreenResponse);
		}),
	);

	router.post(
		"/:sessionId/presenter-codes",
		instructorHandler<SessionParams>(async (req, res) => {
			// The id first: an unknown session is a 404 whatever the body says.
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			parseBody(createPresenterCodeRequestSchema, req);
			if (presenters === undefined) {
				throw sessionNotFound();
			}
			let issued;
			try {
				issued = await presenters.createCode(req.instructor.id, sessionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(201).json({ code: issued.code, expiresAt: issued.expiresAt.toISOString() } satisfies PresenterCodeResponse);
		}),
	);

	router.get(
		"/:sessionId/presenters",
		instructorHandler<SessionParams>(async (req, res) => {
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			if (presenters === undefined) {
				throw sessionNotFound();
			}
			let paired;
			try {
				paired = await presenters.count(req.instructor.id, sessionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ count: paired } satisfies PresenterCountResponse);
		}),
	);

	router.delete(
		"/:sessionId/presenters",
		instructorHandler<SessionParams>(async (req, res) => {
			// The id first: an unknown session is a 404 whatever the body says.
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			parseBody(disconnectPresentersRequestSchema, req);
			if (presenters === undefined) {
				throw sessionNotFound();
			}
			let revoked: string[];
			try {
				revoked = await presenters.disconnect(req.instructor.id, sessionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(204).end();
			// Once the rows are revoked and the owner answered: a socket that
			// watches again from here on is refused by its row.
			events.presentersDisconnected?.(revoked);
		}),
	);

	router.get(
		"/:sessionId/questions/:questionId/results",
		instructorHandler<ResultsParams>(async (req, res) => {
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			// Not checked here: the store finds no question for an id that is not a UUID.
			const questionId = req.params.questionId.toLowerCase();
			const question = await responses.question(req.instructor.id, sessionId, questionId);
			if (!question) {
				// Only the owner's own session is told apart from a missing one.
				const owned = await sessions.get(req.instructor.id, sessionId);
				throw owned ? new ApiError(404, QUESTION_NOT_FOUND) : sessionNotFound();
			}
			// Tallied by its type's plugin (ADR-015), so a type that is not installed has none.
			if (registry.plugin(question.type) === undefined) {
				throw new ApiError(409, QUESTION_TYPE_UNAVAILABLE);
			}
			const results = await tallyQuestionResults({ registry, responses, resultsQueue }, req.instructor.id, sessionId, question);
			if (results === undefined) {
				throw new ApiError(409, QUESTION_TYPE_UNAVAILABLE);
			}
			res.status(200).json({ results, question } satisfies QuestionResultsResponse);
		}),
	);

	router.get(
		"/:sessionId/questions",
		instructorHandler<SessionParams>(async (req, res) => {
			const sessionId = sessionIdParam(req.params.sessionId);
			let shown;
			try {
				shown = await sessions.shownQuestions(req.instructor.id, sessionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ questions: shown } satisfies SessionQuestionsResponse);
		}),
	);

	router.get(
		"/:sessionId/pins",
		instructorHandler<SessionParams>(async (req, res) => {
			const sessionId = sessionIdParam(req.params.sessionId);
			let pins;
			try {
				pins = await sessions.pins(req.instructor.id, sessionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ pins } satisfies SessionPinsResponse);
		}),
	);

	router.put(
		"/:sessionId/current-question",
		instructorHandler<SessionParams>(async (req, res) => {
			// The id first: an unknown session is a 404 whatever the body says.
			const sessionId = sessionIdParam(req.params.sessionId);
			const { questionId } = parseBody(setCurrentQuestionRequestSchema, req);
			let session;
			try {
				session = await sessions.setCurrentQuestion(req.instructor.id, sessionId, questionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ session } satisfies SessionResponse);
			// After the answer is on its way, so the caller hears it first.
			events.sessionChanged(sessions.stateOf(session));
		}),
	);

	router.post(
		"/:sessionId/close-question",
		instructorHandler<SessionParams>(async (req, res) => {
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			const { questionId } = parseBody(closeQuestionRequestSchema, req);
			let session;
			try {
				session = await sessions.closeQuestion(req.instructor.id, sessionId, questionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ session } satisfies SessionResponse);
			// After the answer is on its way, so the caller hears it first.
			events.sessionChanged(sessions.stateOf(session));
		}),
	);

	router.put(
		"/:sessionId/answer-revealed",
		instructorHandler<SessionParams>(async (req, res) => {
			// Lower case, as the results route has it, so the store and the push see one spelling.
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			const { questionId, revealed } = parseBody(setAnswerRevealedRequestSchema, req);
			let session;
			try {
				session = await sessions.setAnswerRevealed(req.instructor.id, sessionId, questionId, revealed);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ session } satisfies SessionResponse);
			// After the answer is on its way, so the caller hears it first.
			events.sessionChanged(sessions.stateOf(session));
		}),
	);

	router.get(
		"/:sessionId/qa",
		instructorHandler<SessionParams>(async (req, res) => {
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			if (qa === undefined) {
				throw new Error("sessions: the Q&A list was asked for with no Q&A store");
			}
			// Never who asked: the store gives only what the instructor may see.
			const questions = await qa.forSession(req.instructor.id, sessionId);
			if (!questions) {
				throw sessionNotFound();
			}
			res.status(200).json({ questions } satisfies SessionQaResponse);
		}),
	);

	router.put(
		"/:sessionId/qa",
		instructorHandler<SessionParams>(async (req, res) => {
			// The id first: an unknown session is a 404 whatever the body says.
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			const settings = parseBody(setSessionQaRequestSchema, req);
			let session;
			try {
				session = await sessions.setQa(req.instructor.id, sessionId, settings);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ session } satisfies SessionResponse);
			// After the answer is on its way, so the caller hears it first.
			events.sessionChanged(sessions.stateOf(session));
		}),
	);

	router.put(
		"/:sessionId/results-shown",
		instructorHandler<SessionParams>(async (req, res) => {
			// Lower case, as the reveal route has it, so the store and the push see one spelling.
			const sessionId = sessionIdParam(req.params.sessionId).toLowerCase();
			const { questionId, shown } = parseBody(setResultsShownRequestSchema, req);
			let session;
			try {
				session = await sessions.setResultsShown(req.instructor.id, sessionId, questionId, shown);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ session } satisfies SessionResponse);
			// After the answer is on its way, so the caller hears it first.
			events.sessionChanged(sessions.stateOf(session));
		}),
	);

	router.post(
		"/:sessionId/end",
		instructorHandler<SessionParams>(async (req, res) => {
			const sessionId = sessionIdParam(req.params.sessionId);
			parseBody(endSessionRequestSchema, req);
			let session;
			try {
				session = await sessions.end(req.instructor.id, sessionId);
			} catch (error) {
				throw toSessionApiError(error);
			}
			res.status(200).json({ session } satisfies SessionResponse);
			// After the answer is on its way, so the caller hears it first.
			events.sessionChanged(sessions.stateOf(session));
		}),
	);

	return router;
}
