import { z } from "zod";

/**
 * The body of every error response the API sends, whatever the status code.
 * `error` is a short, human-readable sentence safe to show to the user; it
 * never carries stack traces, driver messages or connection details.
 */
export const errorResponseSchema = z.object({
	error: z.string().min(1),
});

export type ErrorResponse = z.infer<typeof errorResponseSchema>;
