/**
 * The multiple-choice editor's draft and its conversions to and from the
 * shared contract. Kept apart from the components so tests can call them.
 */

import { MCQ_MIN_OPTIONS, type McqOptionInput, type McqQuestion } from "@engageed/shared";

export interface McqDraftOption {
	/** Stable for the life of the draft: the `v-for` key and the base of the row's element ids. */
	key: string
	/** The stored option's id when the option was loaded from the server; absent for a new option. */
	id?: string
	text: string
	correct: boolean
}

export interface McqDraft {
	/** Students may choose more than one option ("select all that apply"). */
	allowMultiple: boolean
	options: McqDraftOption[]
}

let nextKey = 0;

function newKey(): string {
	nextKey += 1;
	return `o${nextKey}`;
}

/** An empty option, not correct. */
export function newMcqOption(): McqDraftOption {
	return { key: newKey(), text: "", correct: false };
}

/** A new question: the minimum number of empty options, none correct. */
export function emptyMcqDraft(): McqDraft {
	return { allowMultiple: false, options: Array.from({ length: MCQ_MIN_OPTIONS }, newMcqOption) };
}

/** A stored question's options, keeping each option's id. Only its content is read. */
export function mcqDraftFromQuestion(question: Pick<McqQuestion, "content">): McqDraft {
	return {
		allowMultiple: question.content.allowMultiple,
		options: question.content.options.map((option) => ({
			key: newKey(),
			id: option.id,
			text: option.text,
			correct: option.correct,
		})),
	};
}

/**
 * The `content` to send: `allowMultiple`, always explicit, then the options
 * in order, each kept option with its `id` (so students' answers still refer
 * to it) and each new one without.
 */
export function mcqContentFromDraft(draft: McqDraft): { allowMultiple: boolean, options: McqOptionInput[] } {
	return {
		allowMultiple: draft.allowMultiple,
		options: draft.options.map(({ id, text, correct }) => (id === undefined ? { text, correct } : { id, text, correct })),
	};
}

/**
 * What a multiline rule checks the length of: the text with Windows line
 * endings counted as one character and surrounding whitespace removed, as
 * the shared `multilineText` schemas normalise it. For an option's counter.
 */
export function normalisedLength(value: unknown): number {
	return String(value ?? "").split("\r\n").join("\n").split("\r").join("\n").trim().length;
}
