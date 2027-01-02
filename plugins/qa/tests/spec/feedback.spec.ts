import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { QA_TYPE, sharedPlugin } from "../support/plugin.js";

/*
 * F18 "Q&A", api-slot slice: a Q&A slot has no right answer, so once its
 * instructor reveals it every student's verdict is ungraded, with empty
 * feedback of the type's own. Core adds the explanation beside it.
 */

describe("the Q&A slot's feedbacker", () => {
	it("gives the verdict ungraded and empty feedback to a student who sent nothing, as none could", async () => {
		const { shared } = await sharedPlugin();

		expect(shared.feedbackFor({}, null, null, [])).toEqual({ verdict: "ungraded", feedback: {} });
	});

	it("gives feedback its own feedback schema parses", async () => {
		const { shared } = await sharedPlugin();

		const { feedback } = shared.feedbackFor({}, null, null, []);

		expect(shared.schemas.feedback.safeParse(feedback).success).toBe(true);
	});
});

describe("the Q&A slot's feedback through the registry", () => {
	it("is the type and the verdict ungraded, and nothing else", async () => {
		const registry = createQuestionRegistry([await sharedPlugin()]);

		expect(registry.feedbackFor({ type: QA_TYPE, content: {} }, null, null, [])).toEqual({
			status: "ok",
			value: { type: QA_TYPE, verdict: "ungraded" },
		});
	});

	it("counts an answer of another type as none, still ungraded", async () => {
		const registry = createQuestionRegistry([await sharedPlugin()]);
		const stray = { type: "io.github.m-messer.engageed.mcq", optionIds: [] } as never;

		expect(registry.feedbackFor({ type: QA_TYPE, content: {} }, stray, null, [])).toEqual({
			status: "ok",
			value: { type: QA_TYPE, verdict: "ungraded" },
		});
	});
});
