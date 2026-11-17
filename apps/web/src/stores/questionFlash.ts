/**
 * stores/questionFlash.ts
 *
 * A one-shot message from the question editor to the question list it
 * returns to: what to announce ("Question 3 saved.") and where focus should
 * land once the list has loaded. The list takes it on its next successful
 * load; a flash for another collection is discarded.
 */

export type QuestionFocusTarget =
	/** The question's heading in the list, e.g. after adding it. */
	| { kind: "question", questionId: string }
	/** The question's Edit button, e.g. after leaving its editor without saving. */
	| { kind: "edit", questionId: string }
	/** The "Add a question" button. */
	| { kind: "add" };

export interface QuestionFlash {
	collectionId: string
	message?: string
	focus?: QuestionFocusTarget
}

let pending: QuestionFlash | null = null;

export function setQuestionFlash(flash: QuestionFlash) {
	pending = flash;
}

/** Returns and clears the pending flash if it is for this collection; any other is discarded. */
export function takeQuestionFlash(collectionId: string): QuestionFlash | null {
	const flash = pending;
	pending = null;
	return flash && flash.collectionId === collectionId ? flash : null;
}
