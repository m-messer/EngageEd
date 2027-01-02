import { z } from "zod";
import { questionEnvelopeSchema, questionResultsEnvelopeSchema, studentQuestionEnvelopeSchema } from "./questions/index.js";
import { JOIN_CODE_ALPHABET, questionPhaseSchema, sessionSchema, sessionStatusSchema } from "./sessions.js";

/**
 * The presenter view (ADR-017): what a lecture projector shows of a live
 * session. The instructor opens it in a window of their own signed-in
 * browser, or pairs another device, such as the lecture PC, with a short
 * single-use code; that device then holds a presenter token scoped to the one
 * session, which reads the screen and watches the presenter room and nothing
 * else.
 */

/** A projector code uses the join code's letters and digits, which are hard to misread. */
export const PRESENTER_CODE_ALPHABET = JOIN_CODE_ALPHABET;
export const PRESENTER_CODE_LENGTH = 8;

/** How long a projector code can be used, from when the instructor asked for it. */
export const PRESENTER_CODE_TTL_SECONDS = 300;

/** How many unused codes a session keeps; asking for one more drops the oldest. */
export const PRESENTER_CODES_PER_SESSION = 3;

export const PRESENTER_CODE_REQUIRED = "Enter the code shown on the instructor's screen.";
export const PRESENTER_CODE_MALFORMED = `A projector code is ${PRESENTER_CODE_LENGTH} letters and digits.`;

/**
 * The 400 sentence of `POST /api/presenters` for a code that is not one the
 * API gave, has been used or has expired. It never says which, so trying
 * codes teaches nothing.
 */
export const INVALID_PRESENTER_CODE = "That code didn't work. Ask for a new one on the instructor's screen.";

/** Upper case, without the dash and the spaces a person may type between the two halves. */
function normalisePresenterCode(input: string): string {
	return input
		.toUpperCase()
		.split("")
		.filter((character) => character !== "-" && character.trim() !== "")
		.join("");
}

function isPresenterCode(code: string): boolean {
	return code.length === PRESENTER_CODE_LENGTH && code.split("").every((character) => PRESENTER_CODE_ALPHABET.includes(character));
}

/** A code as the instructor's screen shows it: two groups of four, `K7P4-QXM2`. */
export function formatPresenterCode(code: string): string {
	const half = PRESENTER_CODE_LENGTH / 2;
	return `${code.slice(0, half)}-${code.slice(half)}`;
}

/** A projector code as typed: case, the dash and spaces do not matter. It comes out as stored, `K7P4QXM2`. */
export const presenterCodeSchema = z
	.string({ error: PRESENTER_CODE_REQUIRED })
	.transform(normalisePresenterCode)
	.pipe(z.string().min(1, PRESENTER_CODE_REQUIRED).refine(isPresenterCode, PRESENTER_CODE_MALFORMED));

/**
 * `POST /api/sessions/:sessionId/presenter-codes` request body: `{}`. Gives a
 * new single-use code for a live session's projector. Owner only: another
 * instructor's session, or one that does not exist, answers 404; an ended
 * session answers 409.
 */
export const createPresenterCodeRequestSchema = z.object({}).strict();

export type CreatePresenterCodeRequest = z.infer<typeof createPresenterCodeRequestSchema>;

/** The 201 body of `POST /api/sessions/:sessionId/presenter-codes`: the code, unformatted, and when it stops working. */
export const presenterCodeResponseSchema = z.object({
	code: z.string().refine(isPresenterCode),
	expiresAt: z.iso.datetime(),
});

export type PresenterCodeResponse = z.infer<typeof presenterCodeResponseSchema>;

/**
 * `POST /api/presenters` request body. Public, and rate-limited per address
 * like joining. A code the API gave, unused and unexpired, is used up and
 * answers 204 with the presenter cookie set; anything else answers 400
 * `INVALID_PRESENTER_CODE`.
 */
export const pairPresenterRequestSchema = z
	.object({
		code: presenterCodeSchema,
	})
	.strict();

export type PairPresenterRequest = z.infer<typeof pairPresenterRequestSchema>;

/**
 * `DELETE /api/sessions/:sessionId/presenters` request body: `{}`. Disconnects
 * every projector paired with the session, at once: 204. Owner only, 404
 * otherwise. A projector in the instructor's own signed-in window is not
 * paired and is not affected.
 */
export const disconnectPresentersRequestSchema = z.object({}).strict();

export type DisconnectPresentersRequest = z.infer<typeof disconnectPresentersRequestSchema>;

/** The 200 body of `GET /api/sessions/:sessionId/presenters`: how many projectors are paired with the session now. Owner only. */
export const presenterCountResponseSchema = z.object({
	count: z.number().int().min(0),
});

export type PresenterCountResponse = z.infer<typeof presenterCountResponseSchema>;

/** Why the question on screen cannot be shown: its type is not installed, its content needs a newer plugin, or its plugin now refuses it. */
export const presenterUnavailableReasonSchema = z.enum(["notInstalled", "needsNewerPlugin", "unreadable"]);

export type PresenterUnavailableReason = z.infer<typeof presenterUnavailableReasonSchema>;

/**
 * How the projector may show the question on screen. `student`: as students
 * see it, while its results are hidden and its answer is not revealed, so the
 * projector holds nothing that says which answers are correct. `full`: as the
 * session showed it (ADR-010), once its results are shown or its answer
 * revealed, because results are drawn against it; its explanation is empty
 * until the answer is revealed. `unavailable`: only the prompt, with why.
 */
export const presenterQuestionViewSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("student"), question: studentQuestionEnvelopeSchema }),
	z.object({ kind: z.literal("full"), question: questionEnvelopeSchema }),
	z.object({ kind: z.literal("unavailable"), reason: presenterUnavailableReasonSchema, prompt: z.string() }),
]);

export type PresenterQuestionView = z.infer<typeof presenterQuestionViewSchema>;

/** The question on screen, as the projector shows it. */
export const presenterScreenQuestionSchema = z
	.object({
		/** The question's head id, as everywhere else. */
		id: z.uuid(),
		/** Its place in the collection now, from 1. */
		number: z.number().int().min(1),
		phase: questionPhaseSchema,
		answerRevealed: z.boolean(),
		/** Whether the instructor shows the class's results on the projector; reset whenever another question goes on screen. */
		resultsShown: z.boolean(),
		/** The students who have answered it in this session, from stored answers. */
		responseCount: z.number().int().min(0),
		view: presenterQuestionViewSchema,
		/** The question's results, only while they are shown. */
		results: questionResultsEnvelopeSchema.nullable(),
	})
	.superRefine((question, context) => {
		const whole = question.resultsShown || question.answerRevealed;
		if (question.answerRevealed && question.phase !== "closed") {
			context.addIssue({ code: "custom", path: ["answerRevealed"], message: "Only a closed question's answer is revealed." });
		}
		if (question.view.kind === "student" && whole) {
			context.addIssue({ code: "custom", path: ["view"], message: "Shown results or a revealed answer need the whole question." });
		}
		if (question.view.kind === "full" && !whole) {
			context.addIssue({ code: "custom", path: ["view"], message: "The whole question waits for its results to be shown or its answer revealed." });
		}
		if (question.view.kind === "full" && !question.answerRevealed && question.view.question.explanation !== "") {
			context.addIssue({ code: "custom", path: ["view", "question", "explanation"], message: "The explanation waits for the answer to be revealed." });
		}
		if (question.view.kind !== "unavailable" && question.view.question.id !== question.id) {
			context.addIssue({ code: "custom", path: ["view", "question", "id"], message: "The view must be of the question on screen." });
		}
		if (question.results !== null) {
			if (!question.resultsShown || question.view.kind === "unavailable") {
				context.addIssue({ code: "custom", path: ["results"], message: "Results come only while shown, for a question that can be shown." });
			} else if (question.results.questionId !== question.id) {
				context.addIssue({ code: "custom", path: ["results", "questionId"], message: "The results must be the question's own." });
			}
		}
	});

export type PresenterScreenQuestion = z.infer<typeof presenterScreenQuestionSchema>;

/**
 * Everything a projector shows: how to join, and the question on screen if
 * there is one. The 200 body, as `screen`, of
 * `GET /api/sessions/:sessionId/screen` (the owner, signed in) and
 * `GET /api/presenters/me/screen` (the presenter token), and the `presenter:watch` ack.
 * Neither ever carries a student's name or answer.
 */
export const presenterScreenSchema = z
	.object({
		sessionId: z.uuid(),
		status: sessionStatusSchema,
		joinCode: sessionSchema.shape.joinCode,
		collectionTitle: z.string(),
		/** Orders screens as `sessionStateSchema.updatedAt` orders states. */
		updatedAt: z.iso.datetime(),
		/** Null between questions and once the session has ended. */
		question: presenterScreenQuestionSchema.nullable(),
	})
	.refine((screen) => screen.status === "live" || screen.question === null, {
		path: ["question"],
		message: "An ended session shows no question.",
	});

export type PresenterScreen = z.infer<typeof presenterScreenSchema>;

export const presenterScreenResponseSchema = z.object({
	screen: presenterScreenSchema,
});

export type PresenterScreenResponse = z.infer<typeof presenterScreenResponseSchema>;

/**
 * A question's answer count, sent to the presenter room after answers arrive
 * whether or not its results are shown. `version` is the one its results
 * carry, so a client keeps the highest of either.
 */
export const responseCountUpdateSchema = z
	.object({
		sessionId: z.uuid(),
		questionId: z.uuid(),
		version: z.number().int().min(0),
		responseCount: z.number().int().min(0),
	})
	.strict();

export type ResponseCountUpdate = z.infer<typeof responseCountUpdateSchema>;

/**
 * The Socket.IO room of a session's paired projectors, joined only by
 * `presenter:watch` with a presenter token. It gets `session:state`,
 * `session:responseCount`, and `session:results` while results are shown or
 * the answer is revealed; never anything else of the instructor room.
 */
export const sessionPresenterRoom = (sessionId: string) => `session:${sessionId.toLowerCase()}:presenter`;

/** The acknowledgement of `presenter:watch`: the screen now, or a sentence safe to show. */
export const presenterWatchAckSchema = z.discriminatedUnion("ok", [
	z.object({ ok: z.literal(true), screen: presenterScreenSchema }),
	z.object({ ok: z.literal(false), error: z.string().min(1) }),
]);

export type PresenterWatchAck = z.infer<typeof presenterWatchAckSchema>;

/**
 * The sentences a `presenter:watch` ack can carry besides
 * `SESSION_SOCKET_ERRORS.serviceUnavailable`: the socket holds no valid
 * presenter token, or it has been disconnected. Not worth retrying.
 */
export const PRESENTER_SOCKET_ERRORS = {
	notPaired: "This projector is not paired with a session.",
} as const;
