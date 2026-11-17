import type { Request } from "express";
import type { z } from "zod";
import { ApiError } from "./errors";

/**
 * Parses the body with a shared schema, or throws a 400 with the first
 * message. Unknown fields are dropped by zod's default object parsing, so a
 * client cannot set a field the schema does not name.
 */
export function parseBody<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
	if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
		throw new ApiError(400, "The request body must be a JSON object.");
	}
	const parsed = schema.safeParse(req.body);
	if (!parsed.success) {
		throw new ApiError(400, parsed.error.issues[0]?.message ?? "Invalid request.");
	}
	return parsed.data;
}
