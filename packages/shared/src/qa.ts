import { z } from "zod";
import { normaliseText } from "./normalise.js";
import { idInputSchema } from "./questions/index.js";
import { hasBidiControls, hasControlCharacters, hasVisibleCharacter } from "./text.js";

/**
 * Audience questions (Q&A, F18): questions students ask an instructor during
 * a live session, as opposed to the questions of a collection that students
 * answer. A session's Q&A is open while the session is live and either its
 * instructor has switched Q&A on, which keeps it open through every question
 * and between them, or a Q&A slot is on screen and open: a question whose
 * type's plugin says it collects audience questions instead of answers. A
 * question asked while a Q&A slot is on screen and open belongs to that slot,
 * whether or not Q&A is also switched on.
 *
 * Core stores every question, one row each, so a student asks as many as
 * the session's rate limit lets them. The instructor sees each question and
 * when it was asked, never who asked it; students see only their own. The
 * text is plain text everywhere, never Markdown or maths.
 */

/** The longest question, in characters once trimmed. */
export const QA_QUESTION_MAX_LENGTH = 200;

/** The fewest and most questions a student may ask a minute, as an instructor sets it per session. */
export const QA_PER_MINUTE_MIN = 1;
export const QA_PER_MINUTE_MAX = 30;

/** The limit a session starts with. */
export const QA_PER_MINUTE_DEFAULT = 5;

/**
 * The most questions one session keeps, withdrawn ones not counted, so the
 * instructor's list stays small enough to send whole.
 */
export const QA_MAX_PER_SESSION = 1000;

/** The 409 sentence of asking while the session's Q&A is not open, or once it has ended. */
export const QA_CLOSED = "Questions are closed right now.";

/** The 409 sentence of asking once a session holds `QA_MAX_PER_SESSION` questions. */
export const QA_SESSION_FULL = "This session can't take any more questions.";

/**
 * The 400 sentence of answering a Q&A slot with `PUT /api/participants/me/response`:
 * a slot takes audience questions, never answers, open or closed.
 */
export const ANSWERS_NOT_TAKEN = "This question takes questions, not answers.";

/** The 404 sentence of withdrawing a question that is not one of this student's, or no longer exists. */
export const QA_QUESTION_NOT_FOUND = "That question could not be found.";

/** The 429 sentence of asking faster than the session's limit, which it names. */
export function tooManyQaQuestions(perMinute: number): string {
	const questions = perMinute === 1 ? "question" : "questions";
	return `You can ask ${perMinute} ${questions} a minute. Wait a moment and try again.`;
}

/**
 * A question's text as a student types it: trimmed, 1 to 200 characters, on
 * one line, with no control or text-direction characters, and something
 * visible. It is stored and shown exactly as it comes out. An empty or
 * over-long question gets that one message and no other.
 */
export const qaQuestionTextSchema = z
	.string({ error: "You must enter your question." })
	.trim()
	.min(1, { error: "You must enter your question.", abort: true })
	.max(QA_QUESTION_MAX_LENGTH, { error: `Your question must be at most ${QA_QUESTION_MAX_LENGTH} characters long.`, abort: true })
	.refine((text) => !hasControlCharacters(text), "Your question cannot contain line breaks or control characters.")
	.refine((text) => !hasBidiControls(text), "Your question cannot contain text-direction control characters.")
	.refine(hasVisibleCharacter, "Your question must contain at least one visible character.");

const perMinuteMessage = `Questions a minute must be a whole number from ${QA_PER_MINUTE_MIN} to ${QA_PER_MINUTE_MAX}.`;

const perMinuteSchema = z
	.number({ error: perMinuteMessage })
	.int(perMinuteMessage)
	.min(QA_PER_MINUTE_MIN, perMinuteMessage)
	.max(QA_PER_MINUTE_MAX, perMinuteMessage);

/**
 * A session's Q&A settings as its instructor sees them: whether Q&A is
 * switched on, and how many questions each student may ask a minute, which
 * holds for a Q&A slot too. A session starts with Q&A off and
 * `QA_PER_MINUTE_DEFAULT`.
 */
export const sessionQaSettingsSchema = z.object({
	enabled: z.boolean({ error: "You must say whether Q&A is on." }),
	perMinute: perMinuteSchema,
});

export type SessionQaSettings = z.infer<typeof sessionQaSettingsSchema>;

/**
 * `PUT /api/sessions/:sessionId/qa` request body: switches the session's Q&A
 * on or off and sets its limit, both at once, while the session is live.
 * 200 with the session; everyone watching gets the new `session:state`.
 * Owner only, 404 otherwise; an ended session answers 409. A new limit holds
 * from the next question asked.
 */
export const setSessionQaRequestSchema = sessionQaSettingsSchema.strict();

export type SetSessionQaRequest = z.infer<typeof setSessionQaRequestSchema>;

/**
 * A session's Q&A as everyone watching it is told, students included:
 * `open` while a student may ask (see the top of this module), `slot` while
 * the question on screen is a Q&A slot, open or closed, so a student's page
 * shows the Q&A up front in place of an answer, and the limit, so a student's
 * page can say it. All false, beside the limit, once the session has ended.
 */
export const sessionQaStateSchema = z.object({
	open: z.boolean(),
	slot: z.boolean(),
	perMinute: perMinuteSchema,
});

export type SessionQaState = z.infer<typeof sessionQaStateSchema>;

/**
 * `POST /api/participants/me/qa` request body: one question, by its text.
 * 201 with the question as stored. While the session's Q&A is not open, or
 * once the session has ended, 409 `QA_CLOSED`; once the session holds
 * `QA_MAX_PER_SESSION` questions, 409 `QA_SESSION_FULL`; faster than the
 * session's limit, 429 with `tooManyQaQuestions` and Retry-After, storing
 * nothing. The instructor room gets `qa:asked`.
 */
export const askQaQuestionRequestSchema = z
	.object({
		text: qaQuestionTextSchema,
	})
	.strict();

export type AskQaQuestionRequest = z.infer<typeof askQaQuestionRequestSchema>;

/**
 * `DELETE /api/participants/me/qa` request body: withdraws one of this
 * student's questions by its id, which deletes it. The path is fixed because
 * the participant routes are public to the sign-in guard, which matches
 * exactly. 204; whether Q&A is open or not, until the session ends, when it
 * answers 409 `QA_CLOSED`. Another student's question, or one already
 * withdrawn, answers 404 `QA_QUESTION_NOT_FOUND`. The instructor room gets
 * `qa:withdrawn`.
 */
export const withdrawQaQuestionRequestSchema = z
	.object({
		id: idInputSchema,
	})
	.strict();

export type WithdrawQaQuestionRequest = z.infer<typeof withdrawQaQuestionRequestSchema>;

/** One of a student's own questions, as they see it. Timestamps are ISO 8601 strings. */
export const ownQaQuestionSchema = z.object({
	id: z.uuid(),
	text: z.string(),
	askedAt: z.iso.datetime(),
});

export type OwnQaQuestion = z.infer<typeof ownQaQuestionSchema>;

/** The 201 body of `POST /api/participants/me/qa`. */
export const ownQaQuestionResponseSchema = z.object({
	question: ownQaQuestionSchema,
});

export type OwnQaQuestionResponse = z.infer<typeof ownQaQuestionResponseSchema>;

/**
 * The 200 body of `GET /api/participants/me/qa`: this student's questions in
 * this session, oldest first, whichever way they were asked, and for an
 * ended session too.
 */
export const ownQaQuestionsResponseSchema = z.object({
	questions: z.array(ownQaQuestionSchema).max(QA_MAX_PER_SESSION),
});

export type OwnQaQuestionsResponse = z.infer<typeof ownQaQuestionsResponseSchema>;

/**
 * One audience question as the instructor sees it: never who asked it.
 * `questionId` is the Q&A slot it was asked in, the slot's question id, or
 * null when it was asked while Q&A was switched on and no slot was open.
 */
export const qaQuestionSchema = z.object({
	id: z.uuid(),
	text: z.string(),
	askedAt: z.iso.datetime(),
	questionId: z.uuid().nullable(),
});

export type QaQuestion = z.infer<typeof qaQuestionSchema>;

/**
 * The 200 body of `GET /api/sessions/:sessionId/qa`: every question of the
 * session not withdrawn, oldest first, then by id, live or ended. Owner only:
 * another instructor's session, or one that does not exist, answers 404.
 * A slot's list is the entries with its `questionId`.
 */
export const sessionQaResponseSchema = z.object({
	questions: z.array(qaQuestionSchema).max(QA_MAX_PER_SESSION),
});

export type SessionQaResponse = z.infer<typeof sessionQaResponseSchema>;

/** The payload of `qa:withdrawn`: the question that went, by its id. */
export const qaWithdrawnSchema = z.object({
	id: z.uuid(),
});

export type QaWithdrawn = z.infer<typeof qaWithdrawnSchema>;

/** How audience questions are compared when grouped: case, spacing and final marks ignored, accents kept. */
const QA_NORMALISATION = { caseSensitive: false, ignoreAccents: false, dropFinalMarks: true };

/** Questions that normalise to the same text, as one line of the instructor's list. */
export interface QaQuestionGroup {
	/** Its most common spelling, the first asked of those on a tie. */
	text: string;
	count: number;
	/** The grouped questions' ids, oldest first. */
	ids: string[];
	/** When the first of them was asked. */
	firstAskedAt: string;
}

function byAskedAt(left: QaQuestion, right: QaQuestion): number {
	if (left.askedAt !== right.askedAt) {
		return left.askedAt < right.askedAt ? -1 : 1;
	}
	if (left.id !== right.id) {
		return left.id < right.id ? -1 : 1;
	}
	return 0;
}

function mostCommonSpelling(questions: readonly QaQuestion[]): string {
	const counts = new Map<string, number>();
	for (const question of questions) {
		counts.set(question.text, (counts.get(question.text) ?? 0) + 1);
	}
	let best = questions[0].text;
	for (const question of questions) {
		if ((counts.get(question.text) ?? 0) > (counts.get(best) ?? 0)) {
			best = question.text;
		}
	}
	return best;
}

/**
 * Groups audience questions that differ only in case, spacing and final
 * full stops, exclamation and question marks: the most asked first, then the
 * group first asked earliest. Pure, so every page groups alike.
 */
export function groupQaQuestions(questions: readonly QaQuestion[]): QaQuestionGroup[] {
	const byText = new Map<string, QaQuestion[]>();
	for (const question of [...questions].sort(byAskedAt)) {
		const key = normaliseText(question.text, QA_NORMALISATION);
		const members = byText.get(key);
		if (members === undefined) {
			byText.set(key, [question]);
		} else {
			members.push(question);
		}
	}
	const groups = [...byText.values()].map((members) => ({
		text: mostCommonSpelling(members),
		count: members.length,
		ids: members.map((member) => member.id),
		firstAskedAt: members[0].askedAt,
	}));
	return groups.sort((left, right) => {
		if (left.count !== right.count) {
			return right.count - left.count;
		}
		if (left.firstAskedAt !== right.firstAskedAt) {
			return left.firstAskedAt < right.firstAskedAt ? -1 : 1;
		}
		return left.ids[0] < right.ids[0] ? -1 : 1;
	});
}
