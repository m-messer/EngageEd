import { z } from "zod";
import { type QaQuestion, type QaWithdrawn, sessionQaSettingsSchema, sessionQaStateSchema } from "./qa.js";
import { idInputSchema, questionEnvelopeSchema, questionResultsEnvelopeSchema, type QuestionResultsEnvelope } from "./questions/index.js";
import type { PresenterWatchAck, ResponseCountUpdate } from "./presenters.js";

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
	/**
	 * Whether the session's projectors show the class's results of the question
	 * on screen (ADR-017). False whenever another question goes on screen or the
	 * screen clears.
	 */
	resultsShown: z.boolean(),
	startedAt: z.iso.datetime(),
	endedAt: z.iso.datetime().nullable(),
	/** Orders changes; see `sessionStateSchema.updatedAt`. */
	updatedAt: z.iso.datetime(),
	/** Whether Q&A is switched on and its limit (F18), as `PUT /api/sessions/:sessionId/qa` set them. */
	qa: sessionQaSettingsSchema,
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
 * `PUT /api/sessions/:sessionId/results-shown` request body: shows or hides
 * the class's results of the question on screen on the session's projectors
 * (ADR-017). It answers 200 with the session. The question named must be the
 * one on screen, so a stale page never shows another question's results: 409
 * unless that question is on screen, open or closed, in a live session.
 * Putting another question on screen, or clearing it, hides them again.
 */
export const setResultsShownRequestSchema = z.object({
	questionId: idInputSchema,
	shown: z.boolean({ error: "You must say whether the results are shown." }),
});

export type SetResultsShownRequest = z.infer<typeof setResultsShownRequestSchema>;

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
	/** Whether the projectors show the results; not something a student must not know (ADR-017). */
	resultsShown: z.boolean(),
	/**
	 * When the session last changed. Every change moves it forward by at least
	 * a millisecond, so it orders states: pushes and acks can arrive out of
	 * order, and a client keeps whichever state, or session from the REST
	 * routes, has the latest `updatedAt` and drops any older one.
	 */
	updatedAt: z.iso.datetime(),
	/** Whether a student may ask the instructor a question now, and the limit (F18); never the instructor's settings. */
	qa: sessionQaStateSchema,
});

export type SessionState = z.infer<typeof sessionStateSchema>;

/**
 * The 200 body of `GET /api/sessions/:sessionId/questions/:questionId/results`:
 * the owner's tally of any question of the session, open, closed or ended.
 * Another instructor's session, or a question not in its collection, answers 404.
 */
export const questionResultsResponseSchema = z.object({
	results: questionResultsEnvelopeSchema,
	/**
	 * The question as this session showed it, so its results are drawn against
	 * the prompt and options students answered, not the question as it is now
	 * (ADR-010). `id` is the question's own id, as in `results.questionId`;
	 * `position`, `hasResponses` and `inUse` describe the question as it is now.
	 */
	question: questionEnvelopeSchema,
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

/** How many sessions one page of a collection's session history holds. */
export const SESSION_HISTORY_PAGE_SIZE = 20;

/** The 400 sentence of a session history cursor that is not one the API gave. */
export const INVALID_SESSION_HISTORY_CURSOR = "That page of sessions could not be found. Reload the list.";

/** The longest cursor the API gives; anything longer is refused unread. */
export const SESSION_HISTORY_CURSOR_MAX_LENGTH = 200;

/**
 * The query of `GET /api/collections/:collectionId/sessions`. Without a
 * cursor it gives the first page; with one, the page after the one whose
 * `nextCursor` it was. The cursor is opaque: a client passes it back as it
 * came, and one the API did not give answers 400 with
 * `INVALID_SESSION_HISTORY_CURSOR`. Any other query parameter answers 400.
 */
export const sessionHistoryQuerySchema = z
	.object({
		cursor: z
			.string()
			.min(1, INVALID_SESSION_HISTORY_CURSOR)
			.max(SESSION_HISTORY_CURSOR_MAX_LENGTH, INVALID_SESSION_HISTORY_CURSOR)
			.optional(),
	})
	.strict();

export type SessionHistoryQuery = z.infer<typeof sessionHistoryQuerySchema>;

/** One session of a collection, as its history lists it. */
export const sessionSummarySchema = z.object({
	id: z.uuid(),
	/** A live session is listed too, so its instructor can go back to it. */
	status: sessionStatusSchema,
	startedAt: z.iso.datetime(),
	/** Null while the session is live. */
	endedAt: z.iso.datetime().nullable(),
	/** The students who joined it. */
	participantCount: z.number().int().min(0),
	/** The questions it showed: those it pinned a version of (ADR-010), deleted ones included. */
	shownQuestionCount: z.number().int().min(0),
});

export type SessionSummary = z.infer<typeof sessionSummarySchema>;

/**
 * The 200 body of `GET /api/collections/:collectionId/sessions`: the
 * collection's sessions, live and ended, newest start first, then by id, at
 * most `SESSION_HISTORY_PAGE_SIZE` a page. `nextCursor` is null on the last
 * page. Owner only: another instructor's collection, or one that does not
 * exist, answers 404 like the other collection routes. Deleting a collection
 * deletes its sessions, and with them this history.
 */
export const sessionHistoryResponseSchema = z.object({
	sessions: z.array(sessionSummarySchema).max(SESSION_HISTORY_PAGE_SIZE),
	nextCursor: z.string().min(1).max(SESSION_HISTORY_CURSOR_MAX_LENGTH).nullable(),
});

export type SessionHistoryResponse = z.infer<typeof sessionHistoryResponseSchema>;

/** One question a session showed, as its review lists it. */
export const sessionQuestionSchema = z.object({
	/**
	 * The question as this session showed it, as the results route gives it
	 * (ADR-010): an edit made since does not show. Content stored by a newer
	 * version of its plugin comes with `needsNewerPlugin`, and its type may not
	 * be installed at all.
	 */
	question: questionEnvelopeSchema,
	/**
	 * True when the stored content of the version this session showed is one
	 * its plugin now refuses, for example after an upgrade that tightened its
	 * schema. `question.content` is then null and nothing may render it or ask
	 * for its results; the rest of the session's questions are unaffected.
	 */
	unreadable: z.boolean(),
	/** True when the question has since been deleted from the collection (hidden, ADR-010). */
	deleted: z.boolean(),
	/** The students of this session who answered it. */
	responseCount: z.number().int().min(0),
	/**
	 * When the session first showed it: 1 for the first question shown, then
	 * 2, and so on. Stored with the session, so later edits, reorders and
	 * deletes in the collection never change it.
	 */
	shownOrder: z.number().int().min(1),
	/**
	 * Its zero-based place in the collection when the session first showed
	 * it, stored with the session for the same reason. Two questions can share
	 * one when the collection was reordered during the session.
	 */
	positionWhenShown: z.number().int().min(0),
});

export type SessionQuestion = z.infer<typeof sessionQuestionSchema>;

/**
 * The 200 body of `GET /api/sessions/:sessionId/questions`: every question
 * the session showed (pinned), deleted ones included, in the order the
 * session first showed them (`shownOrder`). A client that lists them in
 * collection order sorts by `positionWhenShown`, then `shownOrder`. Live or
 * ended. Owner only: another instructor's
 * session, or one that does not exist, answers 404 like the other session
 * routes. Each question's results come from
 * `GET /api/sessions/:sessionId/questions/:questionId/results`, which answers
 * for a deleted question too.
 */
export const sessionQuestionsResponseSchema = z.object({
	questions: z.array(sessionQuestionSchema),
});

export type SessionQuestionsResponse = z.infer<typeof sessionQuestionsResponseSchema>;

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
 * `session:results` goes to the instructor room, never to students: a
 * question's tally after answers arrive, pushed by the worker (ADR-009). It
 * also goes to the presenter room while the question's results are shown or
 * its answer revealed, and a projector keeps it only while its latest
 * `session:state` says so for that question (ADR-017).
 * Pushes can arrive out of order, so a client keeps the highest `version`
 * per question, and the results of `GET results`, by the same rule.
 * `qa:asked` and `qa:withdrawn` go to the instructor room only, from the API
 * replica that stored the change (F18): one audience question asked, or
 * withdrawn. A client lays them over `GET /api/sessions/:sessionId/qa` by id,
 * and keeps the ids withdrawn, since a push can arrive before or after the
 * list that holds its question.
 */
export interface SessionServerToClientEvents {
	"session:state": (state: SessionState) => void;
	"session:results": (results: QuestionResultsEnvelope) => void;
	/** To the presenter room only (ADR-017): a question's answer count, whether or not its results are shown. */
	"session:responseCount": (update: ResponseCountUpdate) => void;
	/** To a disconnected projector's sockets, just before they are dropped (ADR-017). */
	"presenter:disconnected": () => void;
	"qa:asked": (question: QaQuestion) => void;
	"qa:withdrawn": (withdrawn: QaWithdrawn) => void;
}

/**
 * Socket.IO events a client sends. `session:watch` joins the session's room;
 * an instructor may watch only their own sessions. Validate the payload with
 * `watchSessionRequestSchema`: the types are not checked on the wire.
 * `student:watch` joins the room of the session the socket's participant
 * token is for, and acks like `session:watch` (see `studentWatchAckSchema`).
 * A participant token never lets a socket `session:watch`.
 * `presenter:watch` joins the presenter room of the session the socket's
 * presenter token is for, and acks with the screen (ADR-017). A presenter
 * token lets a socket do nothing else, and no other credential lets it do this.
 */
export interface SessionClientToServerEvents {
	"session:watch": (request: WatchSessionRequest, ack: (result: WatchSessionAck) => void) => void;
	"student:watch": (ack: (result: WatchSessionAck) => void) => void;
	"presenter:watch": (ack: (result: PresenterWatchAck) => void) => void;
}
