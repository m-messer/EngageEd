import { z } from "zod";
import { idInputSchema, MAX_QUESTIONS_PER_COLLECTION } from "./base.js";
import { mcqQuestionInputSchema, mcqQuestionSchema } from "./mcq.js";

export * from "./base.js";
export * from "./mcq.js";

/**
 * The question-type registry. A question is a discriminated union on `type`.
 * To add a type, write its module next to mcq.ts (stored schema and input
 * schema, each with a literal `type`) and add one entry to each list here.
 */
export const questionSchema = z.discriminatedUnion("type", [mcqQuestionSchema]);

export type Question = z.infer<typeof questionSchema>;

/** A question as the instructor sends it; see each type's input schema. */
export const questionInputSchema = z.discriminatedUnion("type", [mcqQuestionInputSchema], {
	error: "Unknown question type.",
});

export type QuestionInput = z.infer<typeof questionInputSchema>;

/** Every `type` a question can have. */
export const QUESTION_TYPES = questionSchema.options.map((option) => option.shape.type.value);

export type QuestionType = Question["type"];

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
