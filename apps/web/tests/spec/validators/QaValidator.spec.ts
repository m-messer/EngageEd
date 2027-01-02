import { describe, expect, test } from "vitest";
import { parsePerMinute, qaPerMinuteRule } from "../../../src/validators/QaValidator";

const MESSAGE = "Questions a minute must be a whole number from 1 to 30.";

describe("qaPerMinuteRule", () => {
	test("accepts a whole number from 1 to 30 as the field holds it, as text or a number", () => {
		expect(qaPerMinuteRule("1")).toBe(true);
		expect(qaPerMinuteRule("30")).toBe(true);
		expect(qaPerMinuteRule(12)).toBe(true);
	});

	test.each(["0", "31", "2.5", "", "  ", "many", undefined])("refuses %j with the contract's message", (value) => {
		expect(qaPerMinuteRule(value)).toBe(MESSAGE);
	});
});

describe("parsePerMinute", () => {
	test("gives the number of a value the rule accepts, and null otherwise", () => {
		expect(parsePerMinute("12")).toBe(12);
		expect(parsePerMinute("2.5")).toBeNull();
		expect(parsePerMinute("")).toBeNull();
	});
});
