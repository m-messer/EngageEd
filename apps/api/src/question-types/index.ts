import type { Question, QuestionInput, QuestionType } from "@engageed/shared";
import { mcqQuestionType } from "./mcq";
import type { QuestionTypeModule } from "./types";

export type { InputContent, QuestionTypeModule, StoredContent } from "./types";
export { QuestionContentError } from "./types";

/**
 * The server side of the question-type registry, keyed by `type`. To add a
 * type: add its schemas to @engageed/shared's registry, write its module next
 * to mcq.ts and add one entry here. The mapped type makes a missing entry a
 * compile error.
 */
export const questionTypes: { readonly [T in QuestionType]: QuestionTypeModule<T> } = {
	mcq: mcqQuestionType,
};

/**
 * The content to store for `input`, from its type's module. `previous` is the
 * stored question being replaced, which must be of the same type (the store
 * refuses a type change before it gets here).
 */
export function toStoredContent(input: QuestionInput, previous: Question | undefined): Question["content"] {
	if (previous !== undefined && previous.type !== input.type) {
		throw new Error(`question-types: cannot replace a ${previous.type} question's content with ${input.type} content`);
	}
	// A union of modules cannot be called with a union of inputs without this;
	// the type tag ties them together at run time.
	const module = questionTypes[input.type] as unknown as QuestionTypeModule<QuestionType>;
	return module.toStoredContent(input.content as never, previous?.content as never);
}
