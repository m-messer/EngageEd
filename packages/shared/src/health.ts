import { z } from "zod";

/** The backing services the API needs before it can serve requests. */
export const healthDependencySchema = z.enum(["postgres", "redis"]);

export type HealthDependency = z.infer<typeof healthDependencySchema>;

export const dependencyStatusSchema = z.enum(["ok", "unavailable"]);

export type DependencyStatus = z.infer<typeof dependencyStatusSchema>;

/** One status per dependency. Adding a dependency to the enum adds a required key here. */
export const healthChecksSchema = z.record(healthDependencySchema, dependencyStatusSchema);

export type HealthChecks = z.infer<typeof healthChecksSchema>;

/**
 * The part of a healthy response that every version of the API has sent.
 * Prefer `healthOkResponseSchema`, which also requires the per-dependency checks.
 */
export const healthResponseSchema = z.object({
	status: z.literal("ok"),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

/** `GET /health` with status 200: every dependency answered. */
export const healthOkResponseSchema = healthResponseSchema.extend({
	checks: z.record(healthDependencySchema, z.literal("ok")),
});

export type HealthOkResponse = z.infer<typeof healthOkResponseSchema>;

/**
 * `GET /health` with status 503: at least one dependency did not answer in time.
 * `error` is a fixed, human-readable sentence naming the failed dependencies;
 * `checks` says which ones failed. Neither carries driver or connection details.
 */
export const healthUnavailableResponseSchema = z
	.object({
		error: z.string().min(1),
		status: z.literal("unavailable"),
		checks: healthChecksSchema,
	})
	.refine((body) => Object.values(body.checks).includes("unavailable"), {
		message: "an unavailable response must name at least one unavailable dependency",
		path: ["checks"],
	});

export type HealthUnavailableResponse = z.infer<typeof healthUnavailableResponseSchema>;
