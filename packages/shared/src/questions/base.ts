import { z } from "zod";
import { hasBidiControls, hasControlCharacters, hasVisibleCharacter } from "../text.js";

export const QUESTION_PROMPT_MAX_LENGTH = 2000;
export const QUESTION_EXPLANATION_MAX_LENGTH = 2000;
/** The most questions one collection may hold. */
export const MAX_QUESTIONS_PER_COLLECTION = 200;

/** Control characters other than the line break, which a prompt may contain. */
function hasControlCharactersExceptNewline(text: string): boolean {
	return hasControlCharacters(text.replaceAll("\n", ""));
}

/** Text with its line endings made "\n" and its ends trimmed, checked by `rules`. */
function normalisedMultiline<Rules extends z.ZodType<string, string>>(error: string, rules: Rules) {
	return z
		.string({ error })
		.transform((text) => text.replace(/\r\n?/g, "\n").trim())
		.pipe(rules);
}

/** The rules every multiline text follows, empty or not. */
function multilineRules(tooLong: string, maxLength: number) {
	return z
		.string()
		.max(maxLength, tooLong)
		.refine((text) => !hasControlCharactersExceptNewline(text), "The text cannot contain control characters.")
		.refine((text) => !hasBidiControls(text), "The text cannot contain text-direction control characters.");
}

/** Free text that may span several lines. Windows and old Mac line endings become "\n". */
export function multilineText(messages: { required: string; tooLong: string }, maxLength: number) {
	return normalisedMultiline(
		messages.required,
		multilineRules(messages.tooLong, maxLength).refine((text) => text.length > 0 && hasVisibleCharacter(text), messages.required),
	);
}

/**
 * Like `multilineText`, but it may be left empty: text with nothing visible
 * in it, spaces and blank lines included, comes out as "".
 */
export function optionalMultilineText(messages: { invalid: string; tooLong: string }, maxLength: number) {
	return normalisedMultiline(
		messages.invalid,
		multilineRules(messages.tooLong, maxLength).transform((text) => (hasVisibleCharacter(text) ? text : "")),
	);
}

/**
 * An id a client sends back (an option's, a question's in a new order). Any
 * letter case is accepted and it comes out lower case, as the server writes
 * ids, so that two spellings of one id count as the same id.
 */
export const idInputSchema = z.uuid({ error: "Each id must be a valid UUID." }).transform((id) => id.toLowerCase());

export const questionPromptSchema = multilineText(
	{
		required: "You must enter the question.",
		tooLong: `The question must be at most ${QUESTION_PROMPT_MAX_LENGTH} characters long.`,
	},
	QUESTION_PROMPT_MAX_LENGTH,
);

/**
 * What the instructor wants students to read once the answer is revealed
 * (ADR-011): Markdown like the prompt, or "" for none.
 */
export const questionExplanationSchema = optionalMultilineText(
	{
		invalid: "The explanation must be text.",
		tooLong: `The explanation must be at most ${QUESTION_EXPLANATION_MAX_LENGTH} characters long.`,
	},
	QUESTION_EXPLANATION_MAX_LENGTH,
);

/**
 * Whether a question's answer is revealed to students as soon as it closes
 * (ADR-011). The instructor can still reveal or hide it live either way.
 */
const revealOnCloseSchema = z.boolean({ error: "You must say whether to reveal the answer when the question closes." });

/**
 * The fields every stored question has, whatever its type. A question type's
 * own module adds `type` and `content` to these.
 */
export const questionBaseShape = {
	id: z.uuid(),
	collectionId: z.uuid(),
	/** Zero-based place in the collection; positions are contiguous. */
	position: z.number().int().min(0),
	prompt: z.string(),
	/** Shown to students only once the answer is revealed; "" for none. Versioned with the prompt (ADR-010). */
	explanation: z.string(),
	/** Whether closing the question reveals its answer. Not versioned: it is read when the question closes. */
	revealOnClose: z.boolean(),
	/**
	 * True once any student has answered it in any session. Past sessions keep
	 * the version their students answered (ADR-010), so deleting an answered
	 * question hides it and keeps their results.
	 */
	hasResponses: z.boolean(),
	/**
	 * True while it is on students' screens in a live session. Only then can
	 * it not be edited or deleted.
	 */
	inUse: z.boolean(),
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
} as const;

/**
 * The fields an instructor sends for a question of any type; the type's
 * module adds `type` and `content`. Leaving out `explanation` stores "" and
 * leaving out `revealOnClose` stores false; both are left optional here, not
 * defaulted, so a client's body is sent as the client built it.
 */
export const questionInputBaseShape = {
	prompt: questionPromptSchema,
	explanation: questionExplanationSchema.optional(),
	revealOnClose: revealOnCloseSchema.optional(),
} as const;

/**
 * The fields of every question as a student sees it, whatever its type. A
 * question type's module adds `type` and its student `content`, which never
 * says which answers are correct.
 */
export const studentQuestionBaseShape = {
	id: z.uuid(),
	prompt: z.string(),
} as const;

/**
 * The fields of every question's results, whatever its type. A question
 * type's module adds `type` and its own tally.
 */
export const resultsBaseShape = {
	sessionId: z.uuid(),
	questionId: z.uuid(),
	/**
	 * Orders the results of one question in one session: a later tally has a
	 * version at least as high. Pushes can arrive out of order, so a client
	 * keeps the results with the highest version and drops any lower one.
	 */
	version: z.number().int().min(0),
	/** How many participants have answered. */
	responseCount: z.number().int().min(0),
} as const;

/**
 * How a student's answer to a closed, revealed question did (ADR-011), the
 * same for every type so the student's page can say it without knowing the
 * type. `partlyCorrect` is for a type that gives part marks (an MCQ that
 * allows several options). A student who sent nothing gets `unanswered`,
 * whatever the question; an answer to a question that has no correct answer
 * (an MCQ poll) gets `ungraded`. An answer to a type with a checker gets
 * `checking` until its check is stored, and `ungraded` when the check failed
 * (ADR-013).
 */
export const feedbackVerdictSchema = z.enum(["correct", "partlyCorrect", "incorrect", "unanswered", "ungraded", "checking"]);

export type FeedbackVerdict = z.infer<typeof feedbackVerdictSchema>;

/**
 * The fields of every question's feedback to one student, whatever its type.
 * A question type's module adds `type` and what it shows of the right answer.
 */
export const feedbackBaseShape = {
	verdict: feedbackVerdictSchema,
	/** The explanation of the version the session showed; "" for none. */
	explanation: z.string(),
} as const;
