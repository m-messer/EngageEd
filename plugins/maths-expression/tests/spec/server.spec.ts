import { AnswerError } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { serverPlugin } from "../support/plugin.js";

/*
 * F14, slice first-party (F3): the mathsExpression plugin's server part does what
 * the API's mathsExpression module does today, restated here because a package never
 * imports an app. Input goes through the plugin's own input schema first, as
 * it does on the API's request path.
 */

const input = (sent: unknown) => serverPlugin().shared.schemas.contentInput.parse(sent);

describe("the mathsExpression plugin's toStoredContent (F3)", () => {
	it("stores the accepted answers in order, with the maxGroups sent", () => {
		const stored = serverPlugin().server.toStoredContent(input({ acceptedAnswers: ["2x", "x+x"], maxGroups: 3 }), undefined);

		expect(stored).toEqual({ acceptedAnswers: ["2x", "x+x"], maxGroups: 3 });
	});

	it("stores maxGroups 10 when it is left out", () => {
		const stored = serverPlugin().server.toStoredContent(input({ acceptedAnswers: ["2x"] }), undefined);

		expect(stored).toEqual({ acceptedAnswers: ["2x"], maxGroups: 10 });
	});

	it("goes back to maxGroups 10 on a replace that leaves it out, as the whole content is replaced", () => {
		const previous = { acceptedAnswers: ["2x"], maxGroups: 3 };

		const stored = serverPlugin().server.toStoredContent(input({ acceptedAnswers: ["3x"] }), previous);

		expect(stored).toEqual({ acceptedAnswers: ["3x"], maxGroups: 10 });
	});

	it("stores a copy of the accepted answers, not the input's own array", () => {
		const sent = input({ acceptedAnswers: ["2x"] }) as { acceptedAnswers: string[] };

		const stored = serverPlugin().server.toStoredContent(sent, undefined) as { acceptedAnswers: string[] };

		expect(stored.acceptedAnswers).not.toBe(sent.acceptedAnswers);
	});
});

describe("the mathsExpression plugin's toStudentContent (F3)", () => {
	it("gives nothing, built afresh, so no accepted answer can slip through", () => {
		const content = serverPlugin().server.toStudentContent({ acceptedAnswers: ["2x", "x+x"], maxGroups: 10 });

		expect(content).toEqual({});
		expect(serverPlugin().shared.schemas.studentContent.safeParse(content).success).toBe(true);
	});

	it("gives nothing even for content with extra fields", () => {
		expect(serverPlugin().server.toStudentContent({ ...{ acceptedAnswers: ["2x", "x+x"], maxGroups: 10 }, extra: "x" } as never)).toEqual({});
	});
});

describe("the mathsExpression plugin's validateAnswer (F3)", () => {
	it("takes an answer, leaving correctness to the checker", () => {
		expect(() => serverPlugin().server.validateAnswer({ acceptedAnswers: ["2x", "x+x"], maxGroups: 10 }, { latex: "x" })).not.toThrow(AnswerError);
		expect(() => serverPlugin().server.validateAnswer({ acceptedAnswers: ["2x", "x+x"], maxGroups: 10 }, { latex: "x" })).not.toThrow();
	});
});

describe("the mathsExpression plugin's checker part, on the instructor's side (F3)", () => {
	function checked() {
		const part = serverPlugin().checked;
		if (part === undefined) {
			throw new Error("the mathsExpression plugin has no checked part yet");
		}
		return part;
	}

	it("has every accepted answer read on save, in order, named by position, with no settings", () => {
		const references = checked().referencesToCheck(input({ acceptedAnswers: ["2x", " x+x "] }));

		expect(references).toEqual({
			references: [
				{ value: "2x", name: "accepted answer 1" },
				{ value: "x+x", name: "accepted answer 2" },
			],
			settings: {},
		});
	});

	it("previews with no settings", () => {
		expect(checked().previewSettings({ acceptedAnswers: ["2x"], maxGroups: 10 })).toEqual({});
	});
});
