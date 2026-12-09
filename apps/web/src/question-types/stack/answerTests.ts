/**
 * How the editor and the question list name STACK's answer tests. An
 * instructor sees these words, never STACK's own names for the tests.
 */

import { STACK_ANSWER_TESTS, type StackAnswerTest } from "@engageed/shared";

interface AnswerTestText {
	label: string
	description: string
}

const ANSWER_TEST_TEXT: Record<StackAnswerTest, AnswerTestText> = {
	AlgEquiv: { label: "Equivalent", description: "Any answer equal in value to the teacher answer, however it is written." },
	EqualComAss: { label: "Equal up to order", description: "The teacher answer, with terms and factors in any order or grouping." },
	FacForm: { label: "Factorised", description: "Equivalent to the teacher answer and fully factorised." },
	Expanded: { label: "Expanded", description: "Equivalent to the teacher answer and fully expanded." },
};

/** The answer tests in the contract's order, each with its label and a short description. */
export const ANSWER_TEST_OPTIONS = STACK_ANSWER_TESTS.map((value) => ({ value, ...ANSWER_TEST_TEXT[value] }));

/** An answer test's label. */
export function answerTestLabel(answerTest: StackAnswerTest): string {
	return ANSWER_TEST_TEXT[answerTest].label;
}
