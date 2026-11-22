import { z } from "zod";
import { questionResultsSchema, questionSchema, type QuestionResults } from "./questions/index.js";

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
 * Ended is final. (The database's `draft` status is never produced.)
 */
export const sessionStatusSchema = z.enum(["live", "ended"]);

export type SessionStatus = z.infer<typeof sessionStatusSchema>;

/** A session as its instructor sees it. Timestamps are ISO 8601 strings. */
export const sessionSchema = z.object({
	id: z.uuid(),
	collectionId: z.uuid(),
	/** The collection's title now, not when the session started. */
	collectionTitle: z.string(),
	joinCode: z.string().regex(JOIN_CODE_PATTERN),
	status: sessionStatusSchema,
	/** The question students can answer now; null between questions and once ended. */
	currentQuestionId: z.uuid().nullable(),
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
 * of the session's collection opens that question, closing whichever was open;
 * null closes the open question. An ended session answers 409.
 */
export const setCurrentQuestionRequestSchema = z.object({
	questionId: z
		.uuid({ error: "The question id must be a valid UUID or null." })
		.transform((id) => id.toLowerCase())
		.nullable(),
});

export type SetCurrentQuestionRequest = z.infer<typeof setCurrentQuestionRequestSchema>;

/**
 * `POST /api/sessions/:sessionId/end` request body: `{}`. Ends the session and
 * closes its open question. Ending an ended session changes nothing.
 */
export const endSessionRequestSchema = z.object({}).strict();

export type EndSessionRequest = z.infer<typeof endSessionRequestSchema>;

/**
 * The body of starting a session (201 or 200) and the 200 body of
 * `GET /api/sessions/:sessionId`, setting the current question and ending.
 */
export const sessionResponseSchema = z.object({
	session: sessionSchema,
});

export type SessionResponse = z.infer<typeof sessionResponseSchema>;

/**
 * What everyone watching a session is told after every change, and in reply
 * to watching it. It names no instructor and carries nothing a student must
 * not see, because students will watch the same room.
 */
export const sessionStateSchema = z.object({
	sessionId: z.uuid(),
	status: sessionStatusSchema,
	currentQuestionId: z.uuid().nullable(),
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
