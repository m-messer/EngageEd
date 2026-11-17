import type { Question, QuestionInput, QuestionType } from "@engageed/shared";

/** The stored `content` of a question of type `T`, as @engageed/shared's stored schema gives it. */
export type StoredContent<T extends QuestionType> = Extract<Question, { type: T }>["content"];

/** The `content` an instructor sends for a question of type `T`, already parsed by the input schema. */
export type InputContent<T extends QuestionType> = Extract<QuestionInput, { type: T }>["content"];

/**
 * What the API needs to know about one question type, beyond its shared
 * schemas. Everything type-specific on the server lives in one of these, so
 * the routes and the store never look inside `content`.
 */
export type QuestionTypeModule<T extends QuestionType> = {
	/**
	 * The content to store for what the instructor sent. `previous` is the
	 * stored content when replacing a question, undefined when creating one.
	 * Anything that needs a stable identity (an MCQ option) gets a fresh
	 * server-made id unless `previous` already has the id the client sent:
	 * a client-supplied id is never adopted on its own say-so.
	 */
	toStoredContent(input: InputContent<T>, previous: StoredContent<T> | undefined): StoredContent<T>;
};
