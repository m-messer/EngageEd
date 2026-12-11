import type { MathsExpressionCheckSettings, StackCheckSettings } from "@engageed/checkers";
import type { Answer, Question, QuestionInput, QuestionType, StudentQuestion } from "@engageed/shared";

/** The stored `content` of a question of type `T`, as @engageed/shared's stored schema gives it. */
export type StoredContent<T extends QuestionType> = Extract<Question, { type: T }>["content"];

/** The `content` an instructor sends for a question of type `T`, already parsed by the input schema. */
export type InputContent<T extends QuestionType> = Extract<QuestionInput, { type: T }>["content"];

/** A student's `content` of a question of type `T`: what the student view's schema gives it. */
export type StudentContent<T extends QuestionType> = Extract<StudentQuestion, { type: T }>["content"];

/** A student's answer to a question of type `T`, already parsed by the shared answer schema. */
export type AnswerOf<T extends QuestionType> = Extract<Answer, { type: T }>;

/**
 * What the API needs to know about one question type, beyond its shared
 * schemas. Everything type-specific on the server lives in one of these, so
 * the routes and the store never look inside `content`.
 */
export type QuestionTypeModule<T extends QuestionType> = QuestionTypeBasics<T> & CheckedOnSave<T>;

/**
 * The settings each checked type's checker takes, by type. The checker
 * contract no longer lists the checked types (ADR-015), so the API's
 * hand-wired modules do here until it builds them from the plugins.
 */
export type CheckerSettingsByType = {
	mathsExpression: MathsExpressionCheckSettings;
	stack: StackCheckSettings;
};

/** The question types whose answers a checker judges (ADR-012). */
export type CheckedQuestionType = keyof CheckerSettingsByType;

/** One answer of the instructor's that the checker must be able to read, and how to name it in a 400. */
export type ReferenceToCheck = {
	latex: string;
	/** In lower case, as it reads in the middle of a sentence, such as "accepted answer 2". */
	name: string;
};

/**
 * A type with a checker (ADR-012) has the checker read the instructor's
 * accepted or teacher answers on create and replace, before anything is
 * written (ADR-013, "Authoring"), so it must say which they are, and has it
 * read a student's answer as they type, so it must say with which settings. A
 * type without a checker has nothing to add.
 */
type CheckedOnSave<T extends QuestionType> = T extends CheckedQuestionType
	? {
			/**
			 * The answers in what the instructor sent, in order, each checked
			 * against itself, and the settings to check them with.
			 */
			referencesToCheck(input: InputContent<T>): { references: ReferenceToCheck[]; settings: CheckerSettingsByType[T] };
			/**
			 * The settings the checker reads a student's answer with while it is
			 * previewed (ADR-014), from the stored content of the version on screen.
			 */
			previewSettings(content: StoredContent<T>): CheckerSettingsByType[T];
		}
	: unknown;

type QuestionTypeBasics<T extends QuestionType> = {
	/**
	 * Whether the type's answers are checked by a checker (ADR-012). Each
	 * stored answer to a checked type queues an evaluate job (ADR-013).
	 */
	checked: boolean;
	/**
	 * The content to store for what the instructor sent. `previous` is the
	 * stored content when replacing a question, undefined when creating one.
	 * Anything that needs a stable identity (an MCQ option) gets a fresh
	 * server-made id on create, whatever the client sent. On replace, a sent
	 * id keeps its item only if `previous` has it; any other sent id throws
	 * `QuestionContentError`, so a client-supplied id is never adopted.
	 */
	toStoredContent(input: InputContent<T>, previous: StoredContent<T> | undefined): StoredContent<T>;
	/** The stored content as a student sees it: never anything that says which answer is correct. */
	toStudentContent(content: StoredContent<T>): StudentContent<T>;
	/**
	 * Checks an answer, already parsed by the shared schema, against the
	 * question it answers (an MCQ's options, `allowMultiple`). Throws
	 * `AnswerError` when it does not fit.
	 */
	validateAnswer(content: StoredContent<T>, answer: AnswerOf<T>): void;
};

/**
 * The instructor's content cannot be stored, for a reason only the question
 * type can see. The message is shown to the instructor as a 400.
 */
export class QuestionContentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "QuestionContentError";
	}
}

/** The 400 sentence of an answer whose type is not its question's. */
export const ANSWER_WRONG_TYPE = "That answer does not fit this question.";

/**
 * A student's answer does not fit the question, for a reason only the
 * question type can see. The message is shown to the student as a 400.
 */
export class AnswerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AnswerError";
	}
}
