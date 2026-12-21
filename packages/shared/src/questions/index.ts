import { z } from "zod";
import { idInputSchema, MAX_QUESTIONS_PER_COLLECTION } from "./base.js";
import { questionEnvelopeSchema, questionInputEnvelopeSchema } from "./envelope.js";

export * from "./base.js";
export * from "./envelope.js";
export * from "./evaluation.js";

/*
 * No list of question types lives here (ADR-015): every type is a plugin,
 * and the plugin registry built from `PLUGINS` in `@engageed/plugins` parses
 * a type's own part. The request and response schemas below carry the
 * envelopes, which hold the fields core owns beside the type and its part.
 */

/**
 * `POST /api/collections/:collectionId/questions` request body. The new
 * question goes last; its type's plugin parses `content`.
 */
export const createQuestionRequestSchema = questionInputEnvelopeSchema;

export type CreateQuestionRequest = z.infer<typeof createQuestionRequestSchema>;

/**
 * `PUT /api/collections/:collectionId/questions/:questionId` request body:
 * the whole question, replacing what is stored. The `type` cannot change.
 */
export const updateQuestionRequestSchema = questionInputEnvelopeSchema;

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
	question: questionEnvelopeSchema,
});

export type QuestionResponse = z.infer<typeof questionResponseSchema>;

/**
 * The 200 body of `GET /api/collections/:collectionId/questions` and of
 * reordering: every question in the collection, in position order.
 */
export const questionListResponseSchema = z.object({
	questions: z.array(questionEnvelopeSchema),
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
