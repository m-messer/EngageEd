import { Router, type Request, type RequestHandler, type Response } from "express";
import { AnswerError } from "@engageed/plugin-sdk";
import {
	ANSWERS_NOT_TAKEN,
	askQaQuestionRequestSchema,
	type CurrentQuestionResponse,
	joinSessionRequestSchema,
	type OwnQaQuestionResponse,
	type OwnQaQuestionsResponse,
	PARTICIPANT_SOCKET_ERRORS,
	type ParticipantSessionResponse,
	PREVIEW_NOT_SUPPORTED,
	previewAnswerRequestSchema,
	type PreviewAnswerResponse,
	QA_CLOSED,
	QA_QUESTION_NOT_FOUND,
	QA_SESSION_FULL,
	QUESTION_CLOSED,
	QUESTION_TYPE_UNAVAILABLE,
	type SubmitResponseResponse,
	submitResponseEnvelopeSchema,
	TOO_MANY_PREVIEWS,
	TOO_MANY_RESPONSES,
	tooManyQaQuestions,
	UNKNOWN_ANSWER_TYPE,
	withdrawQaQuestionRequestSchema,
} from "@engageed/shared";
import { baseCookieOptions, readCookie } from "../middleware/auth";
import { ApiError } from "../middleware/errors";
import { parseBody } from "../middleware/validation";
import type { Realtime } from "../realtime";
import { installedRegistry, type ServerRegistry } from "../registry";
import { type AnswerPreviewService, PreviewNotSupportedError } from "../services/answer-preview";
import { rateLimitAddress, retryAfterSeconds } from "../services/auth";
import {
	signParticipantToken,
	verifyParticipantToken,
	type ParticipantClaims,
	type ParticipantTokenOptions,
} from "../services/participant-tokens";
import type { EvaluateQueue } from "../services/evaluate-queue";
import type { ParticipantStore } from "../services/participants";
import { QaClosedError, QaQuestionNotFoundError, QaSessionFullError, type QaStore } from "../services/qa";
import type { RateLimiter } from "../services/rate-limit";
import { QuestionTypeUnavailableError } from "../services/questions";
import { ParticipantNotFoundError, QuestionClosedError, type ResponseStore, type StoredAnswer } from "../services/responses";
import { isQaSlotType } from "../services/session-qa";
import type { ResultsQueue } from "../services/results-queue";

export const PARTICIPANT_COOKIE_NAME = "engageed_participant";
/** With Secure, the __Host- prefix also pins the cookie to this host and Path=/. */
export const SECURE_PARTICIPANT_COOKIE_NAME = "__Host-engageed_participant";

export const NO_LIVE_SESSION = "No live session has that join code.";
export const NOT_JOINED = PARTICIPANT_SOCKET_ERRORS.notJoined;
export const TOO_MANY_JOINS = "Too many attempts to join from this network. Try again in a few minutes.";

type ParticipantCookieOptions = { secure: boolean };

/** The window a session's Q&A limit counts questions over: a minute (F18). */
const QA_WINDOW_MS = 60_000;

/** Told of each audience question asked or withdrawn (F18): the realtime, whose `toInstructors` reaches only the instructor room. */
export type QaEvents = Pick<Realtime, "toInstructors">;

export function participantCookieName({ secure }: ParticipantCookieOptions): string {
	return secure ? SECURE_PARTICIPANT_COOKIE_NAME : PARTICIPANT_COOKIE_NAME;
}

export type ParticipantsRouterOptions = {
	participants: ParticipantStore;
	limiter: RateLimiter;
	/**
	 * JOIN_MAX_PER_IP joins per JOIN_WINDOW_SECONDS, and
	 * RESPONSE_MAX_PER_PARTICIPANT answers per RESPONSE_WINDOW_SECONDS, and
	 * PREVIEW_MAX_PER_PARTICIPANT previews per PREVIEW_WINDOW_SECONDS.
	 */
	limits: {
		joinMaxPerIp: number;
		joinWindowSeconds: number;
		responseMaxPerParticipant: number;
		responseWindowSeconds: number;
		previewMaxPerParticipant: number;
		previewWindowSeconds: number;
	};
	participantToken: ParticipantTokenOptions;
	cookie: ParticipantCookieOptions;
	/** Prepended to the limiter's keys. */
	keyPrefix?: string;
	/** The open question and the participants' answers to it (ADR-009). */
	responses: ResponseStore;
	/** Told about every stored answer, after it is committed. */
	resultsQueue: ResultsQueue;
	/**
	 * Given every stored answer to a checked type, after its tally is queued
	 * (ADR-013). The app always passes it; only tests of multiple-choice
	 * answers leave it out, and a checked answer without it is a 500.
	 */
	evaluateQueue?: EvaluateQueue;
	/**
	 * How the question's checker reads the maths a student is typing
	 * (ADR-014). The app always passes it; only tests of the other routes
	 * leave it out, and a preview without it is a 500.
	 */
	answerPreviews?: AnswerPreviewService;
	/** The installed plugins; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
	/**
	 * Every session's audience questions (F18), and who is told of each one
	 * asked or withdrawn. The app always passes both; only tests of the other
	 * routes leave them out, and a Q&A route without them is a 500.
	 */
	qa?: QaStore;
	events?: QaEvents;
};

/** Answers name one participant; no shared cache may keep them. */
const noStore: RequestHandler = (_req, res, next) => {
	res.set("Cache-Control", "no-store");
	next();
};

/**
 * `/api/participants`: students join a live session by its code (`POST /`),
 * read who they are (`GET /me`), read the open question (`GET /me/question`)
 * answer it (`PUT /me/response`), preview a maths answer
 * (`POST /me/preview`, ADR-014), and ask, list and withdraw audience
 * questions (`POST`, `GET` and `DELETE /me/qa`, F18) with the participant
 * token in their cookie (ADR-008, ADR-009). All are in `PUBLIC_API_ROUTES`: nobody signs in.
 */
export function createParticipantsRouter({
	participants,
	limiter,
	limits,
	participantToken,
	cookie,
	keyPrefix = "",
	responses,
	resultsQueue,
	evaluateQueue,
	answerPreviews,
	registry = installedRegistry(),
	qa,
	events,
}: ParticipantsRouterOptions): Router {
	const router = Router();
	router.use(noStore);
	const cookieName = participantCookieName(cookie);

	/** The cookie's token, if any (undefined), and its claims if it verifies. */
	function readToken(req: Request): { present: boolean; claims?: ParticipantClaims } {
		const token = readCookie(req, cookieName);
		if (token === undefined) {
			return { present: false };
		}
		return { present: true, claims: verifyParticipantToken(token, participantToken.secret) };
	}

	function setToken(res: Response, claims: ParticipantClaims): void {
		res.cookie(cookieName, signParticipantToken(claims, participantToken), {
			...baseCookieOptions(cookie),
			maxAge: participantToken.ttlSeconds * 1000,
		});
	}

	function notJoined(res: Response): ApiError {
		res.clearCookie(cookieName, baseCookieOptions(cookie));
		return new ApiError(401, NOT_JOINED);
	}

	router.post("/", async (req, res) => {
		const { joinCode, displayName } = parseBody(joinSessionRequestSchema, req);
		const decision = await limiter.attempt(
			[{ key: `${keyPrefix}join:ip:${rateLimitAddress(req.ip)}`, limit: limits.joinMaxPerIp }],
			limits.joinWindowSeconds * 1000,
		);
		if (!decision.allowed) {
			throw new ApiError(429, TOO_MANY_JOINS, { "Retry-After": String(retryAfterSeconds(decision.retryAfterMs)) });
		}
		// A token that does not verify is replaced, not refused.
		const joined = await participants.join(joinCode, displayName, readToken(req).claims);
		if (!joined) {
			throw new ApiError(404, NO_LIVE_SESSION);
		}
		const { participant, session } = joined.body;
		setToken(res, { participantId: participant.id, sessionId: session.sessionId });
		res.status(joined.created ? 201 : 200).json(joined.body satisfies ParticipantSessionResponse);
	});

	/**
	 * The claims of the cookie's token, or the 401 to throw. Verified before
	 * any lookup: a bad token never reaches the database.
	 */
	function requireClaims(req: Request, res: Response): ParticipantClaims {
		const token = readToken(req);
		if (!token.present) {
			throw new ApiError(401, NOT_JOINED);
		}
		if (!token.claims) {
			throw notJoined(res);
		}
		return token.claims;
	}

	router.get("/me", async (req, res) => {
		const current = await participants.current(requireClaims(req, res));
		if (!current) {
			throw notJoined(res);
		}
		res.status(200).json(current satisfies ParticipantSessionResponse);
	});

	router.get("/me/question", async (req, res) => {
		let current;
		try {
			current = await responses.current(requireClaims(req, res));
		} catch (error) {
			if (error instanceof QuestionTypeUnavailableError) {
				throw new ApiError(409, QUESTION_TYPE_UNAVAILABLE);
			}
			throw error;
		}
		if (!current) {
			throw notJoined(res);
		}
		res.status(200).json(current satisfies CurrentQuestionResponse);
	});

	/**
	 * Why an answer whose type is not installed is refused: the question on
	 * screen is of a type that no longer is (ADR-016), or else no question has
	 * the type. Whatever goes wrong while looking, the answer is still refused.
	 */
	async function refusalOfUnknownType(claims: ParticipantClaims): Promise<ApiError> {
		try {
			await responses.current(claims);
		} catch (error) {
			if (error instanceof QuestionTypeUnavailableError) {
				return new ApiError(409, QUESTION_TYPE_UNAVAILABLE);
			}
		}
		return new ApiError(400, UNKNOWN_ANSWER_TYPE);
	}

	router.put("/me/response", async (req, res) => {
		const claims = requireClaims(req, res);
		const { questionId, answer: sent } = parseBody(submitResponseEnvelopeSchema, req);
		// A Q&A slot takes questions, not answers, open or closed (F18): refused
		// by its type before anything is looked up or counted.
		if (isQaSlotType(registry, sent.type)) {
			throw new ApiError(400, ANSWERS_NOT_TAKEN);
		}
		// Its own fields by its type's plugin, before anything is looked up or counted.
		const parsed = registry.parseAnswer(sent);
		if (parsed.status === "invalid") {
			throw new ApiError(400, parsed.issues[0] ?? UNKNOWN_ANSWER_TYPE);
		}
		const decision = await limiter.attempt(
			[{ key: `${keyPrefix}respond:participant:${claims.participantId}`, limit: limits.responseMaxPerParticipant }],
			limits.responseWindowSeconds * 1000,
		);
		if (!decision.allowed) {
			throw new ApiError(429, TOO_MANY_RESPONSES, { "Retry-After": String(retryAfterSeconds(decision.retryAfterMs)) });
		}
		if (parsed.status === "unavailable") {
			throw await refusalOfUnknownType(claims);
		}
		const answer = parsed.value;
		let stored: StoredAnswer;
		try {
			stored = await responses.submit(claims, questionId, answer);
		} catch (error) {
			if (error instanceof ParticipantNotFoundError) {
				throw notJoined(res);
			}
			if (error instanceof QuestionClosedError) {
				throw new ApiError(409, QUESTION_CLOSED);
			}
			if (error instanceof QuestionTypeUnavailableError) {
				throw new ApiError(409, QUESTION_TYPE_UNAVAILABLE);
			}
			if (error instanceof AnswerError) {
				throw new ApiError(400, error.message);
			}
			throw error;
		}
		// After the commit (ADR-009). If this fails the answer is still stored:
		// a 503, and the student's retry is the same upsert and queues it again.
		await resultsQueue.notify(claims.sessionId, questionId);
		// Then its check (ADR-013): the answer already counts, as checking. The
		// answer's type is its question's, which the store has checked.
		if (registry.isChecked(stored.answer.type)) {
			if (evaluateQueue === undefined) {
				throw new Error("participants: a checked answer was stored with no evaluate queue to check it");
			}
			if (stored.responseId === undefined || stored.revision === undefined) {
				throw new Error("participants: the response store did not say which response it stored");
			}
			await evaluateQueue.enqueue({ sessionId: claims.sessionId, questionId, responseId: stored.responseId, revision: stored.revision });
		}
		res.status(200).json({ answer: stored.answer, updatedAt: stored.updatedAt } satisfies SubmitResponseResponse);
	});

	router.post("/me/preview", async (req, res) => {
		const claims = requireClaims(req, res);
		const { questionId, latex } = parseBody(previewAnswerRequestSchema, req);
		const decision = await limiter.attempt(
			[{ key: `${keyPrefix}preview:participant:${claims.participantId}`, limit: limits.previewMaxPerParticipant }],
			limits.previewWindowSeconds * 1000,
		);
		if (!decision.allowed) {
			throw new ApiError(429, TOO_MANY_PREVIEWS, { "Retry-After": String(retryAfterSeconds(decision.retryAfterMs)) });
		}
		if (answerPreviews === undefined) {
			throw new Error("participants: a preview was asked for with no preview service to answer it");
		}
		let outcome: PreviewAnswerResponse;
		try {
			outcome = await answerPreviews.preview(claims, questionId, latex);
		} catch (error) {
			if (error instanceof ParticipantNotFoundError) {
				throw notJoined(res);
			}
			if (error instanceof QuestionClosedError) {
				throw new ApiError(409, QUESTION_CLOSED);
			}
			if (error instanceof QuestionTypeUnavailableError) {
				throw new ApiError(409, QUESTION_TYPE_UNAVAILABLE);
			}
			if (error instanceof PreviewNotSupportedError) {
				throw new ApiError(400, PREVIEW_NOT_SUPPORTED);
			}
			throw error;
		}
		res.status(200).json(outcome satisfies PreviewAnswerResponse);
	});

	/** The Q&A store and its events, or the 500 of a router built without them. */
	function requireQa(): { qa: QaStore; events: QaEvents } {
		if (qa === undefined || events === undefined) {
			throw new Error("participants: a Q&A route was reached with no Q&A store or events");
		}
		return { qa, events };
	}

	/** The API's answer to a Q&A store's refusal, or the error itself. */
	function toQaApiError(error: unknown, res: Response): unknown {
		if (error instanceof ParticipantNotFoundError) {
			return notJoined(res);
		}
		if (error instanceof QaClosedError) {
			return new ApiError(409, QA_CLOSED);
		}
		if (error instanceof QaSessionFullError) {
			return new ApiError(409, QA_SESSION_FULL);
		}
		if (error instanceof QaQuestionNotFoundError) {
			return new ApiError(404, QA_QUESTION_NOT_FOUND);
		}
		return error;
	}

	router.get("/me/qa", async (req, res) => {
		const claims = requireClaims(req, res);
		const own = await requireQa().qa.own(claims);
		if (!own) {
			throw notJoined(res);
		}
		res.status(200).json({ questions: own } satisfies OwnQaQuestionsResponse);
	});

	router.post("/me/qa", async (req, res) => {
		const claims = requireClaims(req, res);
		const { text } = parseBody(askQaQuestionRequestSchema, req);
		const { qa: store, events: told } = requireQa();
		// Closed is refused before counting, so asking while closed never uses up the limit.
		const asking = await store.askingState(claims);
		if (!asking) {
			throw notJoined(res);
		}
		if (!asking.open) {
			throw new ApiError(409, QA_CLOSED);
		}
		// The session's current limit, so a new one holds from the next question.
		const limitKey = `${keyPrefix}qa:participant:${claims.participantId}`;
		const decision = await limiter.attempt([{ key: limitKey, limit: asking.perMinute }], QA_WINDOW_MS);
		if (!decision.allowed) {
			throw new ApiError(429, tooManyQaQuestions(asking.perMinute), {
				"Retry-After": String(retryAfterSeconds(decision.retryAfterMs)),
			});
		}
		// The store decides open and full again under its lock: the check above only spares the limit.
		let stored;
		try {
			stored = await store.ask(claims, text);
		} catch (error) {
			// A question the store refused was never asked, so it gives its place back.
			if (
				error instanceof QaClosedError ||
				error instanceof QaSessionFullError ||
				error instanceof ParticipantNotFoundError
			) {
				await limiter.forgive([], [limitKey]);
			}
			throw toQaApiError(error, res);
		}
		const { id, askedAt } = stored;
		res.status(201).json({ question: { id, text: stored.text, askedAt } } satisfies OwnQaQuestionResponse);
		told.toInstructors(claims.sessionId, "qa:asked", stored);
	});

	router.delete("/me/qa", async (req, res) => {
		const claims = requireClaims(req, res);
		const { id } = parseBody(withdrawQaQuestionRequestSchema, req);
		const { qa: store, events: told } = requireQa();
		try {
			await store.withdraw(claims, id);
		} catch (error) {
			throw toQaApiError(error, res);
		}
		res.status(204).end();
		told.toInstructors(claims.sessionId, "qa:withdrawn", { id });
	});

	return router;
}
