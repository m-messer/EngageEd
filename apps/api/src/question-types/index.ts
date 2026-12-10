import type { CheckedQuestionType, CheckerSettingsByType } from "@engageed/checkers";
import type { Answer, Question, QuestionInput, QuestionType, StudentQuestion } from "@engageed/shared";
import { mathsExpressionQuestionType } from "./maths-expression";
import { mcqQuestionType } from "./mcq";
import { stackQuestionType } from "./stack";
import { ANSWER_WRONG_TYPE, AnswerError, type QuestionTypeModule, type ReferenceToCheck } from "./types";

export type { AnswerOf, InputContent, QuestionTypeModule, ReferenceToCheck, StoredContent, StudentContent } from "./types";
export { ANSWER_WRONG_TYPE, AnswerError, QuestionContentError } from "./types";

/**
 * The server side of the question-type registry, keyed by `type`. To add a
 * type: add its schemas to @engageed/shared's registry, write its module next
 * to mcq.ts and add one entry here. The mapped type makes a missing entry a
 * compile error.
 */
export const questionTypes: { readonly [T in QuestionType]: QuestionTypeModule<T> } = {
	mcq: mcqQuestionType,
	mathsExpression: mathsExpressionQuestionType,
	stack: stackQuestionType,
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
	return moduleOf(input.type).toStoredContent(input.content as never, previous?.content as never);
}

/** The fields of a stored question the student view and answer checks need. */
export type QuestionOfType = Pick<Question, "id" | "type" | "prompt" | "content">;

/** A union of modules cannot be called with a union of contents; the type tag ties them together at run time. */
function moduleOf(type: QuestionType): QuestionTypeModule<QuestionType> {
	return questionTypes[type] as unknown as QuestionTypeModule<QuestionType>;
}

/** The question as a student sees it, through its type's module: never which answer is correct. */
export function toStudentQuestion({ id, type, prompt, content }: QuestionOfType): StudentQuestion {
	return { id, type, prompt, content: moduleOf(type).toStudentContent(content as never) } as StudentQuestion;
}

/**
 * Checks `answer` against `question` through the question's type module.
 * Throws `AnswerError` when the answer is of another type or does not fit.
 */
export function validateAnswer(question: Pick<Question, "type" | "content">, answer: Answer): void {
	if (answer.type !== question.type) {
		throw new AnswerError(ANSWER_WRONG_TYPE);
	}
	moduleOf(question.type).validateAnswer(question.content as never, answer as never);
}

/** What a save must have the checker read: the type's references in what the instructor sent, and its settings. */
export type ReferencesToCheck = {
	[Type in CheckedQuestionType]: { type: Type; references: ReferenceToCheck[]; settings: CheckerSettingsByType[Type] };
}[CheckedQuestionType];

/**
 * The accepted or teacher answers in `input` that the checker must be able
 * to read before the question is saved (ADR-013, "Authoring"), through its
 * type's module; undefined for a type without a checker.
 */
export function referencesToCheck(input: QuestionInput): ReferencesToCheck | undefined {
	const module = questionTypes[input.type];
	if (!("referencesToCheck" in module)) {
		return undefined;
	}
	// The module was looked up by the input's own type, so its content is the one the module takes.
	const { references, settings } = module.referencesToCheck(input.content as never);
	return { type: input.type, references, settings } as ReferencesToCheck;
}

/**
 * What a student's answer is previewed with (ADR-014): the type, and the
 * settings its module reads from the stored content of the version on
 * screen. Undefined for a type without a checker.
 */
export type PreviewTarget = {
	[Type in CheckedQuestionType]: { type: Type; settings: CheckerSettingsByType[Type] };
}[CheckedQuestionType];

export function previewTarget(question: Pick<Question, "type" | "content">): PreviewTarget | undefined {
	const module = questionTypes[question.type];
	if (!("previewSettings" in module)) {
		return undefined;
	}
	// The module was looked up by the question's own type, so its content is the one the module takes.
	return { type: question.type, settings: module.previewSettings(question.content as never) } as PreviewTarget;
}
