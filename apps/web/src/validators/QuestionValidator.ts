import { questionPromptSchema } from "@engageed/shared";
import { zodRule } from "./zodRule";

/** The rule for a question's prompt, whatever the question's type. */
export const questionPromptRule = zodRule(questionPromptSchema);

/**
 * What a multiline rule checks the length of: the text with Windows line
 * endings counted as one character and surrounding whitespace removed, as
 * the shared `multilineText` schemas normalise it. For a field's counter.
 */
export function normalisedLength(value: unknown): number {
	return String(value ?? "").replace(/\r\n?/g, "\n").trim().length;
}
