import { z } from "zod";
import { idInputSchema, MAX_QUESTIONS_PER_COLLECTION } from "./base.js";
import { questionEnvelopeSchema } from "./envelope.js";
import type { AnswerEvaluation, AnswerGroup, ResponseEntry } from "./evaluation.js";
import {
	feedbackForMathsExpression,
	mathsExpressionAnswerSchema,
	mathsExpressionFeedbackSchema,
	mathsExpressionQuestionInputSchema,
	mathsExpressionQuestionSchema,
	mathsExpressionResultsSchema,
	mathsExpressionStudentQuestionSchema,
	summariseMathsExpression,
} from "./maths-expression.js";
import {
	feedbackForMcq,
	mcqAnswerSchema,
	mcqFeedbackSchema,
	mcqQuestionInputSchema,
	mcqQuestionSchema,
	mcqResultsSchema,
	mcqStudentQuestionSchema,
	summariseMcq,
} from "./legacy-mcq-members.js";
import {
	feedbackForStack,
	stackAnswerSchema,
	stackFeedbackSchema,
	stackQuestionInputSchema,
	stackQuestionSchema,
	stackResultsSchema,
	stackStudentQuestionSchema,
	summariseStack,
} from "./stack.js";

export * from "./base.js";
export * from "./envelope.js";
export * from "./evaluation.js";
export * from "./grouped.js";
export * from "./maths-expression.js";
export * from "./stack.js";

/**
 * The question-type registry. A question is a discriminated union on `type`.
 * To add a type, write its module next to maths-expression.ts (stored, input, student
 * question, answer, results and feedback schemas, each with a literal `type`,
 * a summariser and a feedbacker) and add one entry to each list here, to
 * `summarisers` and to `feedbackers`. A type with a checker (ADR-012) also
 * brings its adapter in `packages/checkers`; its summariser and feedbacker
 * read the stored checks and never call it (ADR-013).
 */
export const questionSchema = z.discriminatedUnion("type", [mcqQuestionSchema, mathsExpressionQuestionSchema, stackQuestionSchema]);

export type Question = z.infer<typeof questionSchema>;

/** A question as the instructor sends it; see each type's input schema. */
export const questionInputSchema = z.discriminatedUnion(
	"type",
	[mcqQuestionInputSchema, mathsExpressionQuestionInputSchema, stackQuestionInputSchema],
	{ error: "Unknown question type." },
);

export type QuestionInput = z.infer<typeof questionInputSchema>;

/** Every `type` a question can have. */
export const QUESTION_TYPES = questionSchema.options.map((option) => option.shape.type.value);

export type QuestionType = Question["type"];

/**
 * An open question as a student sees it: no collection, position or
 * timestamps, and nothing that says which answer is correct. Parsing a stored
 * question with it strips those.
 */
export const studentQuestionSchema = z.discriminatedUnion("type", [
	mcqStudentQuestionSchema,
	mathsExpressionStudentQuestionSchema,
	stackStudentQuestionSchema,
]);

export type StudentQuestion = z.infer<typeof studentQuestionSchema>;

/** A student's answer to a question, of the question's own type; see each type's answer schema. */
export const answerSchema = z.discriminatedUnion("type", [mcqAnswerSchema, mathsExpressionAnswerSchema, stackAnswerSchema], {
	error: "Unknown answer type.",
});

export type Answer = z.infer<typeof answerSchema>;

/** One question's tally in one session; see `resultsBaseShape` and each type's results schema. */
export const questionResultsSchema = z.discriminatedUnion("type", [mcqResultsSchema, mathsExpressionResultsSchema, stackResultsSchema]);

export type QuestionResults = z.infer<typeof questionResultsSchema>;

/**
 * One student's feedback on a closed question once its answer is revealed
 * (ADR-011); see `feedbackBaseShape` and each type's feedback schema. Only
 * `GET /api/participants/me/question` carries it.
 */
export const questionFeedbackSchema = z.discriminatedUnion("type", [mcqFeedbackSchema, mathsExpressionFeedbackSchema, stackFeedbackSchema]);

export type QuestionFeedback = z.infer<typeof questionFeedbackSchema>;

type ContentOf<T extends QuestionType> = Extract<Question, { type: T }>["content"];
type AnswerOf<T extends QuestionType> = Extract<Answer, { type: T }>;
type ResultsOf<T extends QuestionType> = Extract<QuestionResults, { type: T }>;

/** What `summariseResponses` gives: a type's results without what only the caller knows. */
export type QuestionSummary<T extends QuestionType = QuestionType> = T extends QuestionType
	? Omit<ResultsOf<T>, "sessionId" | "questionId" | "version">
	: never;

/**
 * Each type's tally of its own answers, without `responseCount`. A type
 * without a checker ignores the evaluations and the groups. A mapped type, so
 * leaving a type out does not compile.
 */
const summarisers: {
	[T in QuestionType]: (
		content: ContentOf<T>,
		entries: ResponseEntry<AnswerOf<T>>[],
		groups: readonly AnswerGroup[],
	) => Omit<QuestionSummary<T>, "responseCount">;
} = {
	mcq: summariseMcq,
	mathsExpression: summariseMathsExpression,
	stack: summariseStack,
};

/**
 * Tallies the answers to a question, through its type's summariser, and
 * counts them as `responseCount` (one answer per participant is stored).
 * Each entry is a stored answer with its stored check (ADR-013), null when it
 * has not been checked or its type has no checker; `groups` are the
 * question's answer groups in the session, empty for a type without a
 * checker. An entry whose answer is of another type than the question's is
 * left out of both. The caller adds `sessionId`, `questionId` and `version`,
 * then has a `QuestionResults`.
 *
 * Pure, so the worker's push and the API's `GET results` agree.
 */
export function summariseResponses<T extends QuestionType>(
	question: { type: T; content: ContentOf<T> },
	entries: readonly ResponseEntry<Answer>[],
	groups: readonly AnswerGroup[],
): QuestionSummary<T> {
	const own = entries.filter((entry): entry is ResponseEntry<AnswerOf<T>> => entry.answer.type === question.type);
	// TypeScript cannot follow T from the lookup to its argument; the mapped type keeps each entry right.
	const summarise = summarisers[question.type] as (
		content: ContentOf<T>,
		entries: ResponseEntry<AnswerOf<T>>[],
		groups: readonly AnswerGroup[],
	) => object;
	return { ...summarise(question.content, own, groups), responseCount: own.length } as QuestionSummary<T>;
}

/** A type's feedback without the explanation the caller adds; distributes over a union of types, as `QuestionSummary` does. */
type FeedbackOf<T extends QuestionType> = T extends QuestionType ? Omit<Extract<QuestionFeedback, { type: T }>, "explanation"> : never;

/**
 * Each type's feedback to one student. A type without a checker ignores the
 * evaluation and the groups. A mapped type, so leaving a type out does not
 * compile.
 */
const feedbackers: {
	[T in QuestionType]: (
		content: ContentOf<T>,
		answer: AnswerOf<T> | null,
		evaluation: AnswerEvaluation | null,
		groups: readonly AnswerGroup[],
	) => FeedbackOf<T>;
} = {
	mcq: feedbackForMcq,
	mathsExpression: feedbackForMathsExpression,
	stack: feedbackForStack,
};

/**
 * One student's feedback on a question once its answer is revealed
 * (ADR-011), through its type's feedbacker, from the answer's stored check
 * and the question's answer groups (ADR-013). An answer of another type than
 * the question's counts as no answer. The caller adds the explanation of the
 * version the session showed. Pure, like `summariseResponses`.
 *
 * The evaluation and the groups default to none, as for a type without a
 * checker, because the web app's tests build MCQ feedback with this function
 * and two arguments.
 */
export function feedbackFor<T extends QuestionType>(
	question: { type: T; content: ContentOf<T> },
	answer: Answer | null,
	evaluation: AnswerEvaluation | null = null,
	groups: readonly AnswerGroup[] = [],
): FeedbackOf<T> {
	const own = answer !== null && answer.type === question.type ? (answer as AnswerOf<T>) : null;
	// TypeScript cannot follow T from the lookup to its argument; the mapped type keeps each entry right.
	const feedback = feedbackers[question.type] as (
		content: ContentOf<T>,
		answer: AnswerOf<T> | null,
		evaluation: AnswerEvaluation | null,
		groups: readonly AnswerGroup[],
	) => FeedbackOf<T>;
	return feedback(question.content, own, evaluation, groups);
}

/**
 * `POST /api/collections/:collectionId/questions` request body. The new
 * question goes last.
 */
export const createQuestionRequestSchema = questionInputSchema;

export type CreateQuestionRequest = z.infer<typeof createQuestionRequestSchema>;

/**
 * `PUT /api/collections/:collectionId/questions/:questionId` request body:
 * the whole question, replacing what is stored. The `type` cannot change.
 */
export const updateQuestionRequestSchema = questionInputSchema;

export type UpdateQuestionRequest = z.infer<typeof updateQuestionRequestSchema>;

/**
 * `PUT /api/collections/:collectionId/questions/order` request body: the id of
 * every question in the collection, each exactly once, in the new order.
 */
export const reorderQuestionsRequestSchema = z.object({
	questionIds: z
		.array(idInputSchema, { error: "You must give the questions in their new order." })
		.max(MAX_QUESTIONS_PER_COLLECTION, `A collection can have at most ${MAX_QUESTIONS_PER_COLLECTION} questions.`)
		.refine((ids) => new Set(ids).size === ids.length, "Each question can appear only once."),
});

export type ReorderQuestionsRequest = z.infer<typeof reorderQuestionsRequestSchema>;

/** The 201 body of creating a question and the 200 body of reading or replacing one. */
export const questionResponseSchema = z.object({
	question: questionSchema,
});

export type QuestionResponse = z.infer<typeof questionResponseSchema>;

/**
 * The 200 body of `GET /api/collections/:collectionId/questions` and of
 * reordering: every question in the collection, in position order.
 */
export const questionListResponseSchema = z.object({
	questions: z.array(questionSchema),
});

export type QuestionListResponse = z.infer<typeof questionListResponseSchema>;

/**
 * The bodies of `questionResponseSchema` and `questionListResponseSchema`
 * for a question of any installed type (ADR-015): each question is an
 * envelope, whose content its type's plugin parses. What the API sends.
 */
export const questionEnvelopeResponseSchema = z.object({
	question: questionEnvelopeSchema,
});

export type QuestionEnvelopeResponse = z.infer<typeof questionEnvelopeResponseSchema>;

export const questionListEnvelopeResponseSchema = z.object({
	questions: z.array(questionEnvelopeSchema),
});

export type QuestionListEnvelopeResponse = z.infer<typeof questionListEnvelopeResponseSchema>;
