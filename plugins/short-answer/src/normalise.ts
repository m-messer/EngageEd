import { normaliseText } from "@engageed/plugin-sdk";

export { collapseWhitespace } from "@engageed/plugin-sdk";

/** How a question compares typed answers: its two matching options. */
export interface ShortAnswerMatching {
	/** When true, `Paris` and `paris` are different answers. */
	caseSensitive: boolean;
	/** When true, `résumé` and `resume` are the same answer. */
	ignoreAccents: boolean;
}

/**
 * The text two answers are compared by (F16): the SDK's `normaliseText` with
 * the question's matching options, always dropping the final full stops,
 * exclamation and question marks. Pure: the summariser, the feedbacker and
 * the input schema all use it.
 */
export function normaliseShortAnswer(text: string, matching: ShortAnswerMatching): string {
	return normaliseText(text, { caseSensitive: matching.caseSensitive, ignoreAccents: matching.ignoreAccents, dropFinalMarks: true });
}
