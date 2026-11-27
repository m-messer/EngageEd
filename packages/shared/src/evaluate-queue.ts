import { z } from "zod";

/**
 * Answer checks (ADR-013). After storing an answer to a question type with a
 * checker, the API queues a job naming the response and the revision it
 * stored; the worker checks it through the checker facade (ADR-012) and
 * writes the evaluation only while the response still has that revision.
 * The API and the worker must agree on these names.
 */

/** The BullMQ queue of evaluate jobs. */
export const EVALUATE_QUEUE_NAME = "engageed-evaluate";

/** An evaluate job: check this response as it was at `revision`. */
export const evaluateJobSchema = z.object({
	sessionId: z.uuid(),
	questionId: z.uuid(),
	responseId: z.uuid(),
	/** The response's `answer_revision` when the job was queued; a newer answer makes the job's check stale. */
	revision: z.number().int().min(1),
});

export type EvaluateJob = z.infer<typeof evaluateJobSchema>;

/**
 * The BullMQ job id of an evaluate job: one per revision of a response, so
 * queuing the same revision twice adds one job. BullMQ refuses ids with a
 * colon, so the parts are joined with hyphens.
 */
export const evaluateJobId = (responseId: string, revision: number) => `evaluate-${responseId.toLowerCase()}-${revision}`;
