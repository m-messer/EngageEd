import { describe, expect, expectTypeOf, it } from "vitest";
import { defineComponent } from "vue";
import type { PluginTypes } from "../../src/plugin.js";
import { type InstructorComponents, type StudentComponents, type WebPart } from "../../src/web.js";

const answerComponent = defineComponent({ name: "ShortAnswer" });
const feedbackComponent = defineComponent({ name: "ShortFeedback" });
const editorComponent = defineComponent({ name: "ShortEditor" });
const summaryComponent = defineComponent({ name: "ShortSummary" });
const resultsComponent = defineComponent({ name: "ShortResults" });

type ShortTypes = PluginTypes & { Content: { accepted: string } };

function shortWebPart(): WebPart<ShortTypes, { accepted: string }> {
	return {
		label: "Short answer",
		noun: "short-answer question",
		emptyDraft: () => ({ accepted: "" }),
		toDraft: (content) => ({ accepted: content.accepted }),
		toContent: (draft) => draft,
		async loadStudentComponents() {
			return { answer: answerComponent, feedback: feedbackComponent };
		},
		async loadInstructorComponents() {
			return { editor: editorComponent, summary: summaryComponent, results: resultsComponent };
		},
	};
}

// A joined student's page preloads every type's student components, so it
// must not fetch the editor, summary or results a student never sees.
describe("a web part's loaders", () => {
	it("loads what a student's page shows apart from what an instructor's pages show", async () => {
		const web = shortWebPart();

		expect(await web.loadStudentComponents()).toEqual({ answer: answerComponent, feedback: feedbackComponent });
		expect(await web.loadInstructorComponents()).toEqual({
			editor: editorComponent,
			summary: summaryComponent,
			results: resultsComponent,
		});
	});

	it("gives a student's loader only the answer and the feedback", () => {
		expectTypeOf<keyof StudentComponents>().toEqualTypeOf<"answer" | "feedback">();
		expectTypeOf<keyof InstructorComponents>().toEqualTypeOf<"editor" | "summary" | "results">();
	});

	it("has no single loader for every component", () => {
		expectTypeOf<WebPart>().not.toHaveProperty("load");
	});
});
