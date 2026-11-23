import { z } from "zod";
import { hasBidiControls, hasControlCharacters, hasVisibleCharacter } from "../text.js";

export const QUESTION_PROMPT_MAX_LENGTH = 2000;
/** The most questions one collection may hold. */
export const MAX_QUESTIONS_PER_COLLECTION = 200;

/** Control characters other than the line break, which a prompt may contain. */
function hasControlCharactersExceptNewline(text: string): boolean {
	return hasControlCharacters(text.replaceAll("\n", ""));
}

/** Free text that may span several lines. Windows and old Mac line endings become "\n". */
export function multilineText(messages: { required: string; tooLong: string }, maxLength: number) {
	return z
		.string({ error: messages.required })
		.transform((text) => text.replace(/\r\n?/g, "\n").trim())
		.pipe(
			z
				.string()
				.min(1, messages.required)
				.max(maxLength, messages.tooLong)
				.refine((text) => !hasControlCharactersExceptNewline(text), "The text cannot contain control characters.")
				.refine((text) => !hasBidiControls(text), "The text cannot contain text-direction control characters.")
				.refine(hasVisibleCharacter, messages.required),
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
 * The fields every stored question has, whatever its type. A question type's
 * own module adds `type` and `content` to these.
 */
export const questionBaseShape = {
	id: z.uuid(),
	collectionId: z.uuid(),
	/** Zero-based place in the collection; positions are contiguous. */
	position: z.number().int().min(0),
	prompt: z.string(),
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

/** The fields an instructor sends for a question of any type; the type's module adds `type` and `content`. */
export const questionInputBaseShape = {
	prompt: questionPromptSchema,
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
