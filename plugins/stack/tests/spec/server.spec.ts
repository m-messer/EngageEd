import { AnswerError } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { serverPlugin } from "../support/plugin.js";

/*
 * F14, slice first-party (F3): the stack plugin's server part does what
 * the API's stack module does today, restated here because a package never
 * imports an app. Input goes through the plugin's own input schema first, as
 * it does on the API's request path.
 */

const input = (sent: unknown) => serverPlugin().shared.schemas.contentInput.parse(sent);

describe("the stack plugin's toStoredContent (F3)", () => {
	it("stores the teacher answer, the answer test and the maxGroups sent", () => {
		const stored = serverPlugin().server.toStoredContent(input({ teacherAnswer: "x^2-1", answerTest: "Expanded", maxGroups: 3 }), undefined);

		expect(stored).toEqual({ teacherAnswer: "x^2-1", answerTest: "Expanded", maxGroups: 3 });
	});

	it("stores maxGroups 10 when it is left out", () => {
		const stored = serverPlugin().server.toStoredContent(input({ teacherAnswer: "x", answerTest: "AlgEquiv" }), undefined);

		expect(stored).toEqual({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 10 });
	});

	it("goes back to maxGroups 10 on a replace that leaves it out, as the whole content is replaced", () => {
		const previous = { teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 3 };

		const stored = serverPlugin().server.toStoredContent(input({ teacherAnswer: "y", answerTest: "FacForm" }), previous);

		expect(stored).toEqual({ teacherAnswer: "y", answerTest: "FacForm", maxGroups: 10 });
	});

	it("stores nothing beyond the contract, built field by field", () => {
		const sent = { ...(input({ teacherAnswer: "x", answerTest: "AlgEquiv" }) as object), extra: "x" };

		const stored = serverPlugin().server.toStoredContent(sent as never, undefined);

		expect(stored).toEqual({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 10 });
	});
});

describe("the stack plugin's toStudentContent (F3)", () => {
	it("gives nothing, built afresh, so no teacher answer or answer test can slip through", () => {
		const content = serverPlugin().server.toStudentContent({ teacherAnswer: "x^2-1", answerTest: "AlgEquiv", maxGroups: 10 });

		expect(content).toEqual({});
		expect(serverPlugin().shared.schemas.studentContent.safeParse(content).success).toBe(true);
	});

	it("gives nothing even for content with extra fields", () => {
		expect(serverPlugin().server.toStudentContent({ ...{ teacherAnswer: "x^2-1", answerTest: "AlgEquiv", maxGroups: 10 }, extra: "x" } as never)).toEqual({});
	});
});

describe("the stack plugin's validateAnswer (F3)", () => {
	it("takes an answer, leaving correctness to the checker", () => {
		expect(() => serverPlugin().server.validateAnswer({ teacherAnswer: "x^2-1", answerTest: "AlgEquiv", maxGroups: 10 }, { latex: "x" })).not.toThrow(AnswerError);
		expect(() => serverPlugin().server.validateAnswer({ teacherAnswer: "x^2-1", answerTest: "AlgEquiv", maxGroups: 10 }, { latex: "x" })).not.toThrow();
	});
});

describe("the stack plugin's checker part, on the instructor's side (F3)", () => {
	function checked() {
		const part = serverPlugin().checked;
		if (part === undefined) {
			throw new Error("the stack plugin has no checked part yet");
		}
		return part;
	}

	it.each(["AlgEquiv", "EqualComAss", "FacForm", "Expanded"])(
		"has the teacher answer read on save under algebraic equivalence, whatever test (%s) the instructor chose",
		(answerTest) => {
			const references = checked().referencesToCheck(input({ teacherAnswer: " x^2-1 ", answerTest }));

			expect(references).toEqual({
				references: [{ value: "x^2-1", name: "the teacher answer" }],
				settings: { answerTest: "AlgEquiv" },
			});
		},
	);

	it.each(["AlgEquiv", "EqualComAss", "FacForm", "Expanded"])("previews under the answer test the instructor chose (%s)", (answerTest) => {
		expect(checked().previewSettings({ teacherAnswer: "x", answerTest, maxGroups: 10 })).toEqual({ answerTest });
	});
});
