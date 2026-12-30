import {
	feedbackBaseShape,
	MAX_ANSWER_GROUPS,
	questionBaseShape,
	questionInputBaseShape,
	resultsBaseShape,
	studentQuestionBaseShape,
} from "@engageed/plugin-sdk";
import { DEFAULT_MAX_GROUPS, maxGroupsSchema } from "@engageed/plugin-sdk/maths";
import { z } from "zod";
import { normaliseShortAnswer } from "./normalise.js";

/**
 * A short answer question (F16): the student types a word or a short phrase,
 * and it is right when its normalised text is one of the accepted answers'
 * (`normaliseShortAnswer`). No checker: matching is pure, so the summariser
 * groups answers itself.
 */

/** The plugin's id, which is also its question type (ADR-015). */
export const SHORT_ANSWER_TYPE = "io.github.m-messer.engageed.short-answer";

/** The longest answer, and the longest accepted answer, after trimming. */
export const SHORT_ANSWER_MAX_LENGTH = 60;

export const SHORT_ANSWER_MAX_ACCEPTED_ANSWERS = 20;

/** Both matching options off: how an answer is checked for having anything to match. */
const LOOSEST_MATCHING = { caseSensitive: false, ignoreAccents: false };

/**
 * C0 controls but tab, which is whitespace; DEL; the C1 controls; and the
 * Unicode format characters that draw nothing but change how text compares:
 * zero-width characters and marks, text-direction controls, the word joiner
 * and invisible operators, the isolates, and the byte order mark.
 */
function hasControlOrInvisibleCharacter(text: string): boolean {
	for (const character of text) {
		const codePoint = character.codePointAt(0) ?? 0;
		const isControl = (codePoint < 0x20 && character !== "\t") || (codePoint >= 0x7f && codePoint <= 0x9f);
		const isInvisible =
			(codePoint >= 0x200b && codePoint <= 0x200f) ||
			(codePoint >= 0x202a && codePoint <= 0x202e) ||
			(codePoint >= 0x2060 && codePoint <= 0x2064) ||
			(codePoint >= 0x2066 && codePoint <= 0x2069) ||
			codePoint === 0xfeff;
		if (isControl || isInvisible) {
			return true;
		}
	}
	return false;
}

/** A tab is stored as a space, so the text keeps one kind of gap. */
function tabsToSpaces(text: string): string {
	return text.split("\t").join(" ");
}

const NOTHING_TO_MATCH_ACCEPTED = "Each accepted answer needs a letter, a number or a symbol besides . ! and ?.";

interface TextMessages {
	required: string;
	tooLong: string;
	nothingToMatch: string;
	control: string;
}

/**
 * A typed answer, trimmed: not empty, at most `SHORT_ANSWER_MAX_LENGTH`
 * characters, no control or invisible characters (checked before trimming,
 * which would drop a byte order mark at either end), and something left once
 * normalised. A tab in it becomes a space.
 */
function shortAnswerText(messages: TextMessages) {
	return z
		.string({ error: messages.required })
		.refine((text) => !hasControlOrInvisibleCharacter(text), messages.control)
		.trim()
		.min(1, messages.required)
		.max(SHORT_ANSWER_MAX_LENGTH, messages.tooLong)
		.refine((text) => normaliseShortAnswer(text, LOOSEST_MATCHING) !== "", messages.nothingToMatch)
		.transform(tabsToSpaces);
}

/** One accepted answer as the instructor sends it. */
export const shortAnswerAcceptedAnswerSchema = shortAnswerText({
	required: "You must enter each accepted answer.",
	tooLong: `An accepted answer must be at most ${SHORT_ANSWER_MAX_LENGTH} characters long.`,
	nothingToMatch: NOTHING_TO_MATCH_ACCEPTED,
	control: "An accepted answer cannot contain control or invisible characters.",
});

/** A student's answer as they typed it, trimmed. */
export const shortAnswerTextSchema = shortAnswerText({
	required: "You must enter an answer.",
	tooLong: `Your answer must be at most ${SHORT_ANSWER_MAX_LENGTH} characters long.`,
	nothingToMatch: "Your answer needs a letter, a number or a symbol besides . ! and ?.",
	control: "Your answer cannot contain control or invisible characters.",
});

const caseSensitiveSchema = z.boolean({ error: "You must say whether case matters." });
const ignoreAccentsSchema = z.boolean({ error: "You must say whether accents are ignored." });

/** The stored `content` of a short answer question, as its instructor sees it. */
export const shortAnswerContentSchema = z.object({
	/** As the instructor typed them, in their order. None makes the question a poll. */
	acceptedAnswers: z.array(z.string()).max(SHORT_ANSWER_MAX_ACCEPTED_ANSWERS),
	caseSensitive: caseSensitiveSchema.default(false),
	ignoreAccents: ignoreAccentsSchema.default(false),
	maxGroups: maxGroupsSchema.default(DEFAULT_MAX_GROUPS),
});

export type ShortAnswerContent = z.infer<typeof shortAnswerContentSchema>;

/**
 * The `content` an instructor sends. The options are left optional here, not
 * defaulted, so a client's body is sent as the client built it. Two accepted
 * answers that match each other under the question's own options are
 * refused, the second one named.
 */
export const shortAnswerContentInputSchema = z
	.object({
		acceptedAnswers: z
			.array(shortAnswerAcceptedAnswerSchema, { error: "You must give the accepted answers." })
			.max(
				SHORT_ANSWER_MAX_ACCEPTED_ANSWERS,
				`A short answer question can have at most ${SHORT_ANSWER_MAX_ACCEPTED_ANSWERS} accepted answers.`,
			),
		caseSensitive: caseSensitiveSchema.optional(),
		ignoreAccents: ignoreAccentsSchema.optional(),
		maxGroups: maxGroupsSchema.optional(),
	})
	.superRefine((content, context) => {
		const matching = { caseSensitive: content.caseSensitive ?? false, ignoreAccents: content.ignoreAccents ?? false };
		const seen = new Map<string, string>();
		content.acceptedAnswers.forEach((answer, index) => {
			const normalised = normaliseShortAnswer(answer, matching);
			if (normalised === "") {
				context.addIssue({
					code: "custom",
					path: ["acceptedAnswers", index],
					message: NOTHING_TO_MATCH_ACCEPTED,
				});
				return;
			}
			const earlier = seen.get(normalised);
			if (earlier === undefined) {
				seen.set(normalised, answer);
				return;
			}
			context.addIssue({
				code: "custom",
				path: ["acceptedAnswers", index],
				message: `"${answer}" is the same answer as "${earlier}".`,
			});
		});
	});

export type ShortAnswerContentInput = z.infer<typeof shortAnswerContentInputSchema>;

/** A stored short answer question. */
export const shortAnswerQuestionSchema = z.object({
	...questionBaseShape,
	type: z.literal(SHORT_ANSWER_TYPE),
	content: shortAnswerContentSchema,
});

export type ShortAnswerQuestion = z.infer<typeof shortAnswerQuestionSchema>;

/** A short answer question as the instructor sends it, to create or to replace one. */
export const shortAnswerQuestionInputSchema = z.object({
	...questionInputBaseShape,
	type: z.literal(SHORT_ANSWER_TYPE),
	content: shortAnswerContentInputSchema,
});

export type ShortAnswerQuestionInput = z.infer<typeof shortAnswerQuestionInputSchema>;

/**
 * The `content` of a short answer question as a student sees it: only the
 * answer's length limit, never an accepted answer. Strict, so a client
 * refuses content that would give one away.
 */
export const shortAnswerStudentContentSchema = z
	.object({
		maxLength: z.number().int().positive(),
	})
	.strict();

export type ShortAnswerStudentContent = z.infer<typeof shortAnswerStudentContentSchema>;

/** A short answer question as a student sees it. */
export const shortAnswerStudentQuestionSchema = z.object({
	...studentQuestionBaseShape,
	type: z.literal(SHORT_ANSWER_TYPE),
	content: shortAnswerStudentContentSchema,
});

export type ShortAnswerStudentQuestion = z.infer<typeof shortAnswerStudentQuestionSchema>;

/** A student's answer: plain text, never Markdown or maths. */
export const shortAnswerAnswerSchema = z
	.object({
		type: z.literal(SHORT_ANSWER_TYPE),
		text: shortAnswerTextSchema,
	})
	.strict();

export type ShortAnswerAnswer = z.infer<typeof shortAnswerAnswerSchema>;

/** One group of answers that match: the spelling shown, how many and whether it is accepted. */
export const shortAnswerGroupSchema = z.object({
	text: z.string(),
	count: z.number().int().min(0),
	correct: z.boolean(),
});

export type ShortAnswerGroup = z.infer<typeof shortAnswerGroupSchema>;

/** A short answer question's results: the largest groups, and the answers beyond them as Other. */
export const shortAnswerResultsSchema = z.object({
	...resultsBaseShape,
	type: z.literal(SHORT_ANSWER_TYPE),
	groups: z.array(shortAnswerGroupSchema).max(MAX_ANSWER_GROUPS),
	otherCount: z.number().int().min(0),
});

export type ShortAnswerResults = z.infer<typeof shortAnswerResultsSchema>;

/** A short answer question's feedback to one student once its answer is revealed: the accepted answers. */
export const shortAnswerFeedbackSchema = z.object({
	...feedbackBaseShape,
	type: z.literal(SHORT_ANSWER_TYPE),
	acceptedAnswers: z.array(z.string()),
});

export type ShortAnswerFeedback = z.infer<typeof shortAnswerFeedbackSchema>;
