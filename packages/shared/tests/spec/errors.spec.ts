import { describe, expect, it } from "vitest";
import { errorResponseSchema } from "../../src/errors.js";

describe("errorResponseSchema", () => {
	it("accepts an error message", () => {
		expect(errorResponseSchema.parse({ error: "Not found" })).toEqual({ error: "Not found" });
	});

	it("rejects an empty message", () => {
		expect(errorResponseSchema.safeParse({ error: "" }).success).toBe(false);
	});

	it("rejects a body without a message", () => {
		expect(errorResponseSchema.safeParse({ message: "Not found" }).success).toBe(false);
	});
});
