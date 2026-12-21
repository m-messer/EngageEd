import * as checkers from "@engageed/checkers";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as server from "../../src/server.js";

// A plugin imports only the SDK (ADR-015). The checker contract it implements
// must be the very one the facade, the worker and the API use, or a plugin
// bundled with its own copy of an error class would fail every `instanceof`
// in core.
describe("the server entry's checker contract", () => {
	it("re-exports the checker error classes themselves, not copies", () => {
		expect(server.CheckerTimeoutError).toBe(checkers.CheckerTimeoutError);
		expect(server.CheckerUnavailableError).toBe(checkers.CheckerUnavailableError);
		expect(server.CheckerRejectedError).toBe(checkers.CheckerRejectedError);
	});

	it("lets core recognise an error a plugin throws with the SDK's class", () => {
		const thrownByPlugin = new server.CheckerRejectedError("Unreadable.", { unsupportedForm: true });

		expect(thrownByPlugin).toBeInstanceOf(checkers.CheckerRejectedError);
		expect(thrownByPlugin.unsupportedForm).toBe(true);
	});

	it("re-exports the checker's request, result and preview types unchanged", () => {
		expectTypeOf<server.Checker<{ test: string }>>().toEqualTypeOf<checkers.Checker<{ test: string }>>();
		expectTypeOf<server.CheckRequest<{ test: string }>>().toEqualTypeOf<checkers.CheckRequest<{ test: string }>>();
		expectTypeOf<server.CheckResult>().toEqualTypeOf<checkers.CheckResult>();
		expectTypeOf<server.PreviewResult>().toEqualTypeOf<checkers.PreviewResult>();
		expectTypeOf<server.CheckerRejectedErrorOptions>().toEqualTypeOf<checkers.CheckerRejectedErrorOptions>();
	});
});
