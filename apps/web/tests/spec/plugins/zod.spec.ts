import { describe, expect, it } from "vitest";
import { z } from "zod";

// Zod tests whether it may compile parsers with the Function constructor the
// first time it parses an object. Under the app's Content-Security-Policy
// (script-src 'self') that test is refused and the browser reports a
// violation, so the web app tells zod not to try.

describe("the zod plugin", () => {
	it("turns off zod's compiled parsers when the app's plugins load", async () => {
		await import("@/plugins");

		expect(z.config().jitless).toBe(true);
	});
});
