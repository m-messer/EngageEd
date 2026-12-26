/**
 * The STACK editor's draft and its conversions to and from the shared
 * contract. Kept apart from the components so tests can call them.
 */

import { DEFAULT_MAX_GROUPS } from "@engageed/plugin-sdk/maths";
import { type StackAnswerTest, type StackContent, type StackContentInput } from "./schemas.js";

export interface StackDraft {
	/** LaTeX from the maths input. */
	teacherAnswer: string
	answerTest: StackAnswerTest
	/** As the number field holds it, which may be text while it is being typed. */
	maxGroups: number | string
}

/** A new question: no teacher answer, algebraic equivalence and the default number of groups to show. */
export function emptyStackDraft(): StackDraft {
	return { teacherAnswer: "", answerTest: "AlgEquiv", maxGroups: DEFAULT_MAX_GROUPS };
}

/** A stored question's teacher answer, answer test and groups to show. */
export function stackDraftFromContent(content: StackContent): StackDraft {
	return {
		teacherAnswer: content.teacherAnswer,
		answerTest: content.answerTest,
		maxGroups: content.maxGroups,
	};
}

/**
 * The `content` to send, with the groups to show as a number. A field left
 * empty becomes NaN, which the shared schema refuses with its own message.
 */
export function stackContentFromDraft(draft: StackDraft): StackContentInput {
	return {
		teacherAnswer: draft.teacherAnswer,
		answerTest: draft.answerTest,
		maxGroups: draft.maxGroups === "" ? Number.NaN : Number(draft.maxGroups),
	};
}
