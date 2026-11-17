import { describe, expect, test } from "vitest";
import { collectionTitleRule } from "../../../src/validators/CollectionValidator";

describe("collectionTitleRule", () => {
	test("accepts a title of 1 to 200 characters", () => {
		expect(collectionTitleRule("Week 3 quiz")).toBe(true);
		expect(collectionTitleRule("a".repeat(200))).toBe(true);
	});

	test("rejects an empty or blank title", () => {
		expect(collectionTitleRule("")).toBe("You must enter a title.");
		expect(collectionTitleRule("   ")).toBe("You must enter a title.");
		expect(collectionTitleRule(undefined)).toBe("You must enter a title.");
	});

	test("rejects a 201-character title", () => {
		expect(collectionTitleRule("a".repeat(201))).toBe("The title must be at most 200 characters long.");
	});

	test("rejects line breaks", () => {
		expect(collectionTitleRule("Week\n3")).toBe("The title cannot contain line breaks or control characters.");
	});
});
