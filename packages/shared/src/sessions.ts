import { z } from "zod";
import {
	idInputSchema,
	questionEnvelopeSchema,
	questionResultsEnvelopeSchema,
	questionResultsSchema,
	questionSchema,
	type QuestionResults,
} from "./questions/index.js";

/**
 * Live sessions: an instructor runs one of their collections, opening one
 * question at a time. The REST routes below change a session; Socket.IO
 * tells everyone watching it what changed (see `SessionServerToClientEvents`).
 */

/**
 * The letters and digits a join code is made of: upper case, without 0, 1,
 * I, L and O, which are easy to misread on a projector or mistype on a phone.
 */
export const JOIN_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const JOIN_CODE_LENGTH = 6;

const JOIN_CODE_PATTERN = new RegExp(`^[${JOIN_CODE_ALPHABET}]{${JOIN_CODE_LENGTH}}$`);

/**
 * A join code as a student types it. Surrounding spaces and letter case do
 * not matter: it comes out trimmed and upper case, as codes are stored.
 */
export const joinCodeSchema = z
	.string({ error: "You must enter the join code." })
	.trim()
	.toUpperCase()
	.min(1, "You must enter the join code.")
	.regex(JOIN_CODE_PATTERN, `A join code is ${JOIN_CODE_LENGTH} letters and digits.`);

/**
 * A session is live from the moment it starts until its instructor ends it.
 * Ended is final, and clears the screen. (The database's `draft` status is never produced.)
 */
export const sessionStatusSchema = z.enum(["live", "ended"]);

export type SessionStatus = z.infer<typeof sessionStatusSchema>;

/**
 * Where the question on students' screens is (ADR-011): `open` takes
 * answers; `closed` stays on screen, takes no answers and may have its answer
 * revealed. Null when no question is on screen.
 */
export const questionPhaseSchema = z.enum(["open", "closed"]);

export type QuestionPhase = z.infer<typeof questionPhaseSchema>;

/** A session as its instructor sees it. Timestamps are ISO 8601 strings. */
export const sessionSchema = z.object({
	id: z.uuid(),
	collectionId: z.uuid(),
	/** The collection's title now, not when the session started. */
	collectionTitle: z.string(),
	joinCode: z.string().regex(JOIN_CODE_PATTERN),
	status: sessionStatusSchema,
	/** The question on students' screens, open or closed; null between questions and once ended. */
	currentQuestionId: z.uuid().nullable(),
	/** Null exactly when `currentQuestionId` is. */
	questionPhase: questionPhaseSchema.nullable(),
	/** True only while the question on screen is closed and its answer is revealed to students. */
	answerRevealed: z.boolean(),
	startedAt: z.iso.datetime(),
	endedAt: z.iso.datetime().nullable(),
	/** Orders changes; see `sessionStateSchema.updatedAt`. */
	updatedAt: z.iso.datetime(),
});

export type Session = z.infer<typeof sessionSchema>;

/**
 * `POST /api/collections/:collectionId/sessions` request body: `{}`. Starts a
 * session of the collection, 201 with the new session; if the collection
 * already has a live session, 200 with that one instead, so a collection has
 * at most one live session. A collection with no questions answers 409.
 */
export const startSessionRequestSchema = z.object({}).strict();

export type StartSessionRequest = z.infer<typeof startSessionRequestSchema>;

/**
 * `PUT /api/sessions/:sessionId/current-question` request body. A question id
 * of the session's collection puts it on students' screens, open and not
 * revealed, in place of whichever was there; reopening a closed question
 * keeps its answers. Null clears the screen. An ended session answers 409.
 */
export const setCurrentQuestionRequestSchema = z.object({
	questionId: z
		.uuid({ error: "The question id must be a valid UUID or null." })
		.transform((id) => id.toLowerCase())
		.nullable(),
});

export type SetCurrentQuestionRequest = z.infer<typeof setCurrentQuestionRequestSchema>;

/**
 * `POST /api/sessions/:sessionId/close-question` request body: the id of the
 * question to close. Closes the open question and keeps it on students'
 * screens; its answer is revealed at once when the question's `revealOnClose`
 * is set. The question named must be the one on screen, so a stale page never
 * closes another question: 409 when it is not, when no question is open (none
 * on screen, or it is already closed) or when the session has ended.
 */
export const closeQuestionRequestSchema = z
	.object({
		questionId: idInputSchema,
	})
	.strict();

export type CloseQuestionRequest = z.infer<typeof closeQuestionRequestSchema>;

/**
 * `PUT /api/sessions/:sessionId/answer-revealed` request body: reveals or
 * hides the answer of the closed question on students' screens. The question
 * named must be the one on screen, so a stale page never reveals another
 * question's answer: 409 unless that question is on screen closed in a live
 * session.
 */
export const setAnswerRevealedRequestSchema = z.object({
	questionId: idInputSchema,
	revealed: z.boolean({ error: "You must say whether the answer is revealed." }),
});

export type SetAnswerRevealedRequest = z.infer<typeof setAnswerRevealedRequestSchema>;

/**
 * `POST /api/sessions/:sessionId/end` request body: `{}`. Ends the session and
 * closes its open question. Ending an ended session changes nothing.
 */
export const endSessionRequestSchema = z.object({}).strict();

export type EndSessionRequest = z.infer<typeof endSessionRequestSchema>;

/**
 * The body of starting a session (201 or 200) and the 200 body of
 * `GET /api/sessions/:sessionId`, setting the current question, closing it,
 * revealing or hiding its answer, and ending.
 */
export const sessionResponseSchema = z.object({
	session: sessionSchema,
});

export type SessionResponse = z.infer<typeof sessionResponseSchema>;

/**
 * What everyone watching a session is told after every change, and in reply
 * to watching it. It names no instructor and carries nothing a student must
 * not see, because students will watch the same room: whether the answer is
 * revealed, never what it is (ADR-011).
 */
export const sessionStateSchema = z.object({
	sessionId: z.uuid(),
	status: sessionStatusSchema,
	currentQuestionId: z.uuid().nullable(),
	questionPhase: questionPhaseSchema.nullable(),
	answerRevealed: z.boolean(),
	/**
	 * When the session last changed. Every change moves it forward by at least
	 * a millisecond, so it orders states: pushes and acks can arrive out of
	 * order, and a client keeps whichever state, or session from the REST
	 * routes, has the latest `updatedAt` and drops any older one.
	 */
	updatedAt: z.iso.datetime(),
});

export type SessionState = z.infer<typeof sessionStateSchema>;

/**
 * The 200 body of `GET /api/sessions/:sessionId/questions/:questionId/results`:
 * the owner's tally of any question of the session, open, closed or ended.
 * Another instructor's session, or a question not in its collection, answers 404.
 */
export const questionResultsResponseSchema = z.object({
	results: questionResultsSchema,
	/**
	 * The question as this session showed it, so its results are drawn against
	 * the prompt and options students answered, not the question as it is now
	 * (ADR-010). `id` is the question's own id, as in `results.questionId`;
	 * `position`, `hasResponses` and `inUse` describe the question as it is now.
	 */
	question: questionSchema,
});

export type QuestionResultsResponse = z.infer<typeof questionResultsResponseSchema>;

/**
 * The body of `questionResultsResponseSchema` for a question of any
 * installed type (ADR-015): its results and the question as the session
 * showed it are envelopes, whose own fields the type's plugin parses. What
 * the API sends.
 */
export const questionResultsEnvelopeResponseSchema = z.object({
	results: questionResultsEnvelopeSchema,
	question: questionEnvelopeSchema,
});

export type QuestionResultsEnvelopeResponse = z.infer<typeof questionResultsEnvelopeResponseSchema>;

/**
 * One question a session has pinned a version of (ADR-010), as its
 * instructor's session page needs it to say what a reopen will show.
 */
export const sessionPinSchema = z.object({
	/** The question's head id, as everywhere else. */
	questionId: z.uuid(),
	/** True when the question has changed since the version this session pins was made. */
	editedSincePinned: z.boolean(),
	/**
	 * True when any participant of this session has answered the question, so
	 * a reopen keeps the pinned version and an edit shows from the next session.
	 */
	answeredInSession: z.boolean(),
});

export type SessionPin = z.infer<typeof sessionPinSchema>;

/**
 * The 200 body of `GET /api/sessions/:sessionId/pins`: one entry for each
 * question the session has pinned, live or ended, leaving out questions that
 * have since been deleted (hidden). Owner only: another instructor's session,
 * or one that does not exist, answers 404 like the other session routes.
 */
export const sessionPinsResponseSchema = z.object({
	pins: z.array(sessionPinSchema),
});

export type SessionPinsResponse = z.infer<typeof sessionPinsResponseSchema>;

/** The Socket.IO room of everyone watching a session: only what students may see (`session:state`). */
export const sessionRoom = (sessionId: string) => `session:${sessionId.toLowerCase()}`;

/**
 * The Socket.IO room of the instructors watching a session, joined by
 * `session:watch` after its ownership check and never by a participant token.
 */
export const sessionInstructorRoom = (sessionId: string) => `session:${sessionId.toLowerCase()}:instructor`;

/** The payload of the `session:watch` event. */
export const watchSessionRequestSchema = z.object({
	sessionId: z.uuid(),
});

export type WatchSessionRequest = z.infer<typeof watchSessionRequestSchema>;

/**
 * The acknowledgement of `session:watch`: the session's state now, or a
 * sentence safe to show. "Not yours" and "does not exist" get the same error.
 */
export const watchSessionAckSchema = z.discriminatedUnion("ok", [
	z.object({ ok: z.literal(true), state: sessionStateSchema }),
	z.object({ ok: z.literal(false), error: z.string().min(1) }),
]);

export type WatchSessionAck = z.infer<typeof watchSessionAckSchema>;

/**
 * The sentences a refused handshake (`connect_error`) or a `session:watch` ack
 * can carry. Clients act on them: `serviceUnavailable` is worth retrying,
 * the others are not.
 */
export const SESSION_SOCKET_ERRORS = {
	/** A Postgres or Valkey outage. */
	serviceUnavailable: "The service is unavailable. Try again shortly.",
	/** The session cookie signs nobody in, or no longer does. */
	notSignedIn: "Not signed in.",
	/** Another instructor's session, a missing one or a malformed id. */
	sessionNotFound: "Session not found.",
	/** Anything else that should not have failed. */
	unexpected: "Something went wrong.",
} as const;

/**
 * Socket.IO events the server sends, for `Socket<SessionServerToClientEvents, ...>`.
 * `session:state` goes to everyone watching the session, from whichever API
 * replica made the change.
 * `session:results` goes to the instructor room only, never to students:
 * a question's tally after answers arrive, pushed by the worker (ADR-009).
 * Pushes can arrive out of order, so a client keeps the highest `version`
 * per question, and the results of `GET results`, by the same rule.
 */
export interface SessionServerToClientEvents {
	"session:state": (state: SessionState) => void;
	"session:results": (results: QuestionResults) => void;
}

/**
 * Socket.IO events a client sends. `session:watch` joins the session's room;
 * an instructor may watch only their own sessions. Validate the payload with
 * `watchSessionRequestSchema`: the types are not checked on the wire.
 * `student:watch` joins the room of the session the socket's participant
 * token is for, and acks like `session:watch` (see `studentWatchAckSchema`).
 * A participant token never lets a socket `session:watch`.
 */
export interface SessionClientToServerEvents {
	"session:watch": (request: WatchSessionRequest, ack: (result: WatchSessionAck) => void) => void;
	"student:watch": (ack: (result: WatchSessionAck) => void) => void;
}
