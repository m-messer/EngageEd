import { z } from "zod";
import { QA_TYPE } from "./descriptor.js";

/**
 * A Q&A slot (F18): a question whose prompt invites the class's questions.
 * The prompt and the explanation are core's, so the slot's own part of each
 * envelope is an empty object, strict, and it takes no answers: students ask
 * audience questions instead, which core stores against the slot.
 */

export { QA_TYPE };

/** The slot's own content, as stored, as an instructor sends it and as a student sees it. */
export const qaContentSchema = z.object({}).strict();

export type QaContent = z.infer<typeof qaContentSchema>;

/** Refuses every answer: a slot takes questions, not answers. */
export const qaAnswerSchema = z.never();

/** The slot's own results and feedback: nothing beside core's fields. */
export const qaResultsSchema = z.object({}).strict();
export const qaFeedbackSchema = z.object({}).strict();
