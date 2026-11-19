import { Router, type RequestHandler } from "express";
import {
	endSessionRequestSchema,
	SESSION_SOCKET_ERRORS,
	setCurrentQuestionRequestSchema,
	startSessionRequestSchema,
	type SessionResponse,
	type SessionState,
} from "@engageed/shared";
import { instructorHandler } from "../middleware/auth";
import { ApiError } from "../middleware/errors";
import { parseBody } from "../middleware/validation";
import {
	CollectionHasNoQuestionsError,
	QuestionNotFoundError,
	SessionEndedError,
	SessionNotFoundError,
	toSessionState,
	type LiveSessionStore,
} from "../services/live-sessions";
import { collectionIdParam, toCollectionApiError } from "./collections";
import { QUESTION_NOT_FOUND } from "./questions";

export const SESSION_NOT_FOUND = SESSION_SOCKET_ERRORS.sessionNotFound;
export const SESSION_ENDED = "This session has ended.";
export const COLLECTION_HAS_NO_QUESTIONS = "Add a question before starting a session.";

/** Told about every change to a session made through these routes (Socket.IO, see realtime.ts). */
export type SessionEvents = { sessionChanged(state: SessionState): void };

type CollectionParams = { collectionId: string };
type SessionParams = { sessionId: string };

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
	if (error instanceof CollectionHasNoQuestionsError) {
		return new ApiError(409, COLLECTION_HAS_NO_QUESTIONS);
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

/**
 * `/api/sessions`: read, open and close questions of, and end the signed-in
 * instructor's sessions. After each change it tells `events`, which tells
 * everyone watching (from whichever replica).
 */
export function createSessionsRouter({ sessions, events }: { sessions: LiveSessionStore; events: SessionEvents }): Router {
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
			events.sessionChanged(toSessionState(session));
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
			events.sessionChanged(toSessionState(session));
		}),
	);

	return router;
}
