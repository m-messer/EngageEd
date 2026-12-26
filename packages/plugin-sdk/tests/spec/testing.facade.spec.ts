import * as checkers from "@engageed/checkers";
import { describe, expect, it } from "vitest";
import * as testing from "../../src/testing.js";

/**
 * A plugin's tests put its checker behind the facade core calls every
 * checker through (ADR-012), with its time limit and error mapping, without
 * importing core's checker package: the SDK's testing entry hands them
 * core's own factory.
 */
describe("the testing entry's checker facade", () => {
	it("is core's createCheckerFacade itself", () => {
		expect((testing as Record<string, unknown>).createCheckerFacade).toBe(checkers.createCheckerFacade);
	});
});
