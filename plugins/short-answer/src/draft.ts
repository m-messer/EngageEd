/**
 * The short answer editor's draft and its conversions to and from the shared
 * contract. Kept apart from the components so tests can call them.
 */

import { DEFAULT_MAX_GROUPS } from "@engageed/plugin-sdk/maths";
import type { ShortAnswerContent, ShortAnswerContentInput } from "./schemas.js";

export interface ShortAnswerDraftAnswer {
	/** Stable for the life of the draft: the `v-for` key and the base of the row's element ids. */
	key: string
	text: string
}

export interface ShortAnswerDraft {
	acceptedAnswers: ShortAnswerDraftAnswer[]
	caseSensitive: boolean
	ignoreAccents: boolean
	/** As the number field holds it, which may be text while it is being typed. */
	maxGroups: number | string
}

let nextKey = 0;

/** An empty accepted answer. */
export function newAcceptedAnswer(text = ""): ShortAnswerDraftAnswer {
	nextKey += 1;
	return { key: `a${nextKey}`, text };
}

/** A new question: one empty accepted answer, both options off and the default number of groups to show. */
export function emptyShortAnswerDraft(): ShortAnswerDraft {
	return { acceptedAnswers: [newAcceptedAnswer()], caseSensitive: false, ignoreAccents: false, maxGroups: DEFAULT_MAX_GROUPS };
}

/** A stored question's accepted answers, in order, its options and its groups to show. */
export function shortAnswerDraftFromContent(content: ShortAnswerContent): ShortAnswerDraft {
	return {
		acceptedAnswers: content.acceptedAnswers.map((text) => newAcceptedAnswer(text)),
		caseSensitive: content.caseSensitive,
		ignoreAccents: content.ignoreAccents,
		maxGroups: content.maxGroups,
	};
}

/**
 * The `content` to send: the accepted answers as typed, in order, and the
 * groups to show as a number. A field left empty becomes NaN, which the
 * shared schema refuses with its own message.
 */
export function shortAnswerContentFromDraft(draft: ShortAnswerDraft): ShortAnswerContentInput {
	return {
		acceptedAnswers: draft.acceptedAnswers.map((answer) => answer.text),
		caseSensitive: draft.caseSensitive,
		ignoreAccents: draft.ignoreAccents,
		maxGroups: draft.maxGroups === "" ? Number.NaN : Number(draft.maxGroups),
	};
}
