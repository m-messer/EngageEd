import { describe, expect, it } from "vitest";
import { AnswerError, QuestionContentError } from "@engageed/plugin-sdk";
import { callPlugin, PluginFailedError } from "../../src/index.js";

// F15 (ADR-016): what a plugin's own code throws may quote a student's
// answer, so only the refusals the step's contract gives it get through.

const TYPE = "org.example.tick";

function thrownBy(call: () => unknown): unknown {
	try {
		call();
	} catch (error) {
		return error;
	}
	throw new Error("expected the call to throw");
}

function failWith(error: unknown): () => never {
	return () => {
		throw error;
	};
}

describe("callPlugin", () => {
	it("gives what the step gives", () => {
		expect(callPlugin(TYPE, "tallying answers", () => 3)).toBe(3);
	});

	it.each([
		["an error", new Error("hunter2")],
		["a string", "hunter2"],
		["a refusal this step has no use for", new AnswerError("hunter2")],
	])("names the plugin and the step, and keeps none of its words, when it throws %s", (_what, thrown) => {
		const error = thrownBy(() => callPlugin(TYPE, "tallying answers", failWith(thrown))) as Error;

		expect(error).toBeInstanceOf(PluginFailedError);
		expect(error.message).toContain(TYPE);
		expect(error.message).toContain("tallying answers");
		expect(`${error.message} ${error.stack}`).not.toContain("hunter2");
		expect(error.cause).toBeUndefined();
	});

	it("lets through the refusal the step's contract gives it, and no other", () => {
		const refusal = new AnswerError("Pick a number.");

		expect(thrownBy(() => callPlugin(TYPE, "checking an answer", failWith(refusal), AnswerError))).toBe(refusal);
		expect(
			thrownBy(() => callPlugin(TYPE, "checking an answer", failWith(new QuestionContentError("hunter2")), AnswerError)),
		).toBeInstanceOf(PluginFailedError);
	});
});
