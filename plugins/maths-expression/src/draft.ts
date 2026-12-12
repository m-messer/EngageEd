/**
 * The maths expression editor's draft and its conversions to and from the
 * shared contract. Kept apart from the components so tests can call them.
 */

import { DEFAULT_MAX_GROUPS } from "@engageed/plugin-sdk/maths";
import { type MathsExpressionContent, type MathsExpressionContentInput } from "./schemas.js";

export interface MathsExpressionDraftAnswer {
	/** Stable for the life of the draft: the `v-for` key and the base of the row's element ids. */
	key: string
	/** LaTeX from the maths input. */
	latex: string
}

export interface MathsExpressionDraft {
	acceptedAnswers: MathsExpressionDraftAnswer[]
	/** As the number field holds it, which may be text while it is being typed. */
	maxGroups: number | string
}

let nextKey = 0;

/** An empty accepted answer. */
export function newAcceptedAnswer(latex = ""): MathsExpressionDraftAnswer {
	nextKey += 1;
	return { key: `a${nextKey}`, latex };
}

/** A new question: one empty accepted answer and the default number of groups to show. */
export function emptyMathsExpressionDraft(): MathsExpressionDraft {
	return { acceptedAnswers: [newAcceptedAnswer()], maxGroups: DEFAULT_MAX_GROUPS };
}

/** A stored question's accepted answers, in order, and its groups to show. */
export function mathsExpressionDraftFromContent(content: MathsExpressionContent): MathsExpressionDraft {
	return {
		acceptedAnswers: content.acceptedAnswers.map((latex) => newAcceptedAnswer(latex)),
		maxGroups: content.maxGroups,
	};
}

/**
 * The `content` to send: the accepted answers in order and the groups to
 * show as a number. A field left empty becomes NaN, which the shared
 * schema refuses with its own message.
 */
export function mathsExpressionContentFromDraft(draft: MathsExpressionDraft): MathsExpressionContentInput {
	return {
		acceptedAnswers: draft.acceptedAnswers.map((answer) => answer.latex),
		maxGroups: draft.maxGroups === "" ? Number.NaN : Number(draft.maxGroups),
	};
}
