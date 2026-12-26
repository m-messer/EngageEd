import { z } from "zod";
import { displayNameSchema } from "./auth.js";
import {
	answerEnvelopeSchema,
	answerSchema,
	idInputSchema,
	questionFeedbackEnvelopeSchema,
	questionFeedbackSchema,
	studentQuestionEnvelopeSchema,
	studentQuestionSchema,
} from "./questions/index.js";
import { MATHS_LATEX_MAX_LENGTH, mathsLatexSchema } from "./questions/legacy-grouped.js";
import { joinCodeSchema, questionPhaseSchema, sessionSchema, sessionStateSchema, watchSessionAckSchema } from "./sessions.js";

/**
 * Students: they never sign in. Joining a live session by its code with a
 * display name makes them a participant of that one session, held by a signed
 * participant token in an httpOnly cookie (see ADR-008). The token keeps their
 * identity when the page reloads; it signs nobody in to an instructor route.
 * Besides joining, it reaches `GET /api/participants/me`,
 * `GET /api/participants/me/question`, `PUT /api/participants/me/response`,
 * `POST /api/participants/me/preview` and the socket's `student:watch`. Without a valid token each answers 401
 * and clears the cookie.
 */

/**
 * `POST /api/participants` request body. Joins the live session with that
 * code: 201 with the new participant and the participant cookie. A browser
 * whose token is already for that session gets 200 with the same participant,
 * renamed. An unknown code or an ended session's answers 404; too many joins
 * from one address answer 429 with Retry-After.
 */
export const joinSessionRequestSchema = z
	.object({
		joinCode: joinCodeSchema,
		displayName: displayNameSchema,
	})
	.strict();

export type JoinSessionRequest = z.infer<typeof joinSessionRequestSchema>;

/** A participant as they see themselves. */
export const participantSchema = z.object({
	id: z.uuid(),
	displayName: z.string(),
});

export type Participant = z.infer<typeof participantSchema>;

/**
 * The session a participant joined: its state, which is safe for students,
 * plus the code and title to show them. Never the instructor or the collection id.
 */
export const participantSessionSchema = sessionStateSchema.extend({
	joinCode: sessionSchema.shape.joinCode,
	collectionTitle: z.string(),
});

export type ParticipantSession = z.infer<typeof participantSessionSchema>;

/**
 * The body of joining (201 or 200) and the 200 body of
 * `GET /api/participants/me`, which answers for an ended session too. Without
 * a valid participant token, `me` answers 401 and clears the cookie.
 */
export const participantSessionResponseSchema = z.object({
	participant: participantSchema,
	session: participantSessionSchema,
});

export type ParticipantSessionResponse = z.infer<typeof participantSessionResponseSchema>;

/**
 * The acknowledgement of `student:watch`, which has no payload: the token
 * names the session. The same shape as `session:watch`'s.
 */
export const studentWatchAckSchema = watchSessionAckSchema;

export type StudentWatchAck = z.infer<typeof studentWatchAckSchema>;

/**
 * The sentence a `student:watch` ack carries when the socket holds no valid
 * participant token, or its participant no longer exists. Not worth retrying;
 * an outage gets `SESSION_SOCKET_ERRORS.serviceUnavailable` instead.
 */
export const PARTICIPANT_SOCKET_ERRORS = {
	notJoined: "You have not joined this session.",
} as const;

/**
 * The 200 body of `GET /api/participants/me/question`: the question on the
 * session's screens as a student sees it, whether it is open or closed, and
 * the answer this participant has already sent to it, if any. `feedback` is
 * set only while the question is closed and its answer revealed (ADR-011),
 * from the version the session showed; this participant-scoped route is the
 * only way correctness reaches a student. All four are null between
 * questions and once the session has ended.
 */
export const currentQuestionResponseSchema = z.object({
	question: studentQuestionSchema.nullable(),
	phase: questionPhaseSchema.nullable(),
	answer: answerSchema.nullable(),
	feedback: questionFeedbackSchema.nullable(),
});

export type CurrentQuestionResponse = z.infer<typeof currentQuestionResponseSchema>;

/**
 * The body of `currentQuestionResponseSchema` for a question of any
 * installed type (ADR-015): the question, the answer and the feedback are
 * envelopes, whose own fields the type's plugin parses. What the API sends.
 */
export const currentQuestionEnvelopeResponseSchema = z.object({
	question: studentQuestionEnvelopeSchema.nullable(),
	phase: questionPhaseSchema.nullable(),
	answer: answerEnvelopeSchema.nullable(),
	feedback: questionFeedbackEnvelopeSchema.nullable(),
});

export type CurrentQuestionEnvelopeResponse = z.infer<typeof currentQuestionEnvelopeResponseSchema>;

/**
 * `PUT /api/participants/me/response` request body: an answer to the
 * session's open question, replacing any this participant sent before (one
 * answer per participant per question, last write wins). A question that is
 * not open, or the open question of an ended session, answers 409
 * `QUESTION_CLOSED` and stores nothing. An answer of the wrong type, an option
 * the question does not have, or more than one option when it allows only
 * one answers 400. Too many answers from one participant answer 429
 * `TOO_MANY_RESPONSES` with Retry-After; a Valkey outage answers 503 (the
 * answer may already be stored, and sending it again is safe).
 */
export const submitResponseRequestSchema = z
	.object({
		questionId: idInputSchema,
		answer: answerSchema,
	})
	.strict();

export type SubmitResponseRequest = z.infer<typeof submitResponseRequestSchema>;

/** The 200 body of `PUT /api/participants/me/response`: the answer as stored, and when. */
export const submitResponseResponseSchema = z.object({
	answer: answerSchema,
	updatedAt: z.iso.datetime(),
});

export type SubmitResponseResponse = z.infer<typeof submitResponseResponseSchema>;

/** The body of `submitResponseResponseSchema` for an answer of any installed type (ADR-015). What the API sends. */
export const submitResponseEnvelopeResponseSchema = z.object({
	answer: answerEnvelopeSchema,
	updatedAt: z.iso.datetime(),
});

export type SubmitResponseEnvelopeResponse = z.infer<typeof submitResponseEnvelopeResponseSchema>;

/** The 409 sentence of answering a question that is not open, or whose session has ended. */
export const QUESTION_CLOSED = "This question is closed.";

/**
 * The 409 sentence of opening, showing, answering, previewing or tallying a
 * question whose type no installed plugin provides (ADR-015).
 */
export const QUESTION_TYPE_UNAVAILABLE = "This question's type isn't installed.";

/** The 429 sentence of sending answers faster than the per-participant limit. */
export const TOO_MANY_RESPONSES = "You are sending answers too quickly. Wait a moment and try again.";

/**
 * `POST /api/participants/me/preview` request body (ADR-014): how the open
 * question's checker reads the maths a student has typed, before they send
 * it. It stores nothing and never says whether the answer is right. A
 * question that is not the session's open question, or an ended session's,
 * answers 409 `QUESTION_CLOSED`; an open question whose type has no checker
 * answers 400 `PREVIEW_NOT_SUPPORTED`, and one whose type is not installed
 * 409 `QUESTION_TYPE_UNAVAILABLE` (ADR-015). Too many previews from one participant
 * answer 429 `TOO_MANY_PREVIEWS` with Retry-After, and a Valkey outage 503;
 * the student's page treats both as `unchecked`.
 */
export const previewAnswerRequestSchema = z
	.object({
		questionId: idInputSchema,
		latex: mathsLatexSchema,
	})
	.strict();

export type PreviewAnswerRequest = z.infer<typeof previewAnswerRequestSchema>;

/**
 * The longest read-back a preview carries. A checker may write the answer
 * back at greater length than it was typed (STACK adds `\cdot` and
 * `\left(`), so it is more than an answer may be.
 */
export const PREVIEW_LATEX_MAX_LENGTH = 4 * MATHS_LATEX_MAX_LENGTH;

/**
 * The 200 body of `POST /api/participants/me/preview`: `read` with the answer
 * as the checker read it back, as LaTeX for `MathsLatex`; `unreadable` with
 * a sentence of our own saying why, never the checker's text, which echoes
 * the answer; or `unchecked` when the checker did not answer in time or is
 * unavailable. Only `unreadable` stops the student's page sending.
 */
export const previewAnswerResponseSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("read"), latex: z.string().min(1).max(PREVIEW_LATEX_MAX_LENGTH) }).strict(),
	z.object({ status: z.literal("unreadable"), reason: z.string().min(1) }).strict(),
	z.object({ status: z.literal("unchecked") }).strict(),
]);

export type PreviewAnswerResponse = z.infer<typeof previewAnswerResponseSchema>;

/** The `reason` of an `unreadable` preview. */
export const UNREADABLE_ANSWER = "We can't read this as maths yet. Check for a missing number, bracket or symbol.";

/**
 * The `reason` of an `unreadable` preview of maths that may be right but is
 * written in a form the question's checker cannot check, such as a construct
 * outside STACK's converter.
 */
export const UNSUPPORTED_ANSWER = "We can't check maths written this way. Try writing it another way.";

/** The 400 sentence of previewing an answer to a question whose type has no checker (ADR-015). */
export const PREVIEW_NOT_SUPPORTED = "Answers to this question can't be previewed.";

/** Before ADR-015, the 400 sentence of previewing an answer to a question whose type has no checker. */
export const PREVIEW_NOT_MATHS = "This question does not take a maths answer.";

/** The 429 sentence of asking for previews faster than the per-participant limit. */
export const TOO_MANY_PREVIEWS = "You are checking answers too quickly. Wait a moment and try again.";

/** The web page a join link or QR code opens, for a code as stored (upper case). */
export function joinPath(joinCode: string): string {
	return `/join/${encodeURIComponent(joinCode)}`;
}
