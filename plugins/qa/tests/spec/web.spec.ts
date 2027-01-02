import { createWebRegistry } from "@engageed/plugin-sdk/web";
import { describe, expect, it } from "vitest";
import { audienceQuestionsOf, QA_TYPE, sharedPlugin } from "../support/plugin.js";
import { qaWebPlugin } from "../support/web.js";

/*
 * F18 "Q&A", api-slot slice: the Q&A plugin's web entry, `qaWebPlugin` from
 * `defineWebPlugin`. Its components are written in the web slices; here it
 * must install in the web app's registry, carry the shared part with its
 * flag, and load a component for each of its student and instructor parts.
 * A slot's content is an empty object, so its draft sends one.
 */

describe("the Q&A plugin's web entry", () => {
	it("has the shared plugin's manifest and type, the label Q&A and a noun", async () => {
		const plugin = await qaWebPlugin();

		expect(plugin.manifest).toEqual((await sharedPlugin()).manifest);
		expect(plugin.type).toBe(QA_TYPE);
		expect(plugin.web.label).toBe("Q&A");
		expect(plugin.web.noun.trim()).not.toBe("");
	});

	it("keeps the audienceQuestions flag on its shared part", async () => {
		expect(audienceQuestionsOf(await qaWebPlugin())).toBe(true);
	});

	it("declares resultsHideCorrect, as its results draw no correctness (F19)", async () => {
		expect((await qaWebPlugin()).web.resultsHideCorrect).toBe(true);
	});

	it("installs in the web app's registry on its own", async () => {
		const registry = createWebRegistry([await qaWebPlugin()]);

		expect(registry.plugins.map((plugin) => plugin.type)).toEqual([QA_TYPE]);
	});

	it("loads a component for each of the student's parts: answer and feedback", async () => {
		const components = await (await qaWebPlugin()).web.loadStudentComponents();

		expect(Object.keys(components).sort()).toEqual(["answer", "feedback"]);
		for (const component of Object.values(components)) {
			expect(component).toBeTruthy();
		}
	});

	it("loads a component for each of the instructor's parts: summary, editor and results", async () => {
		const components = await (await qaWebPlugin()).web.loadInstructorComponents();

		expect(Object.keys(components).sort()).toEqual(["editor", "results", "summary"]);
		for (const component of Object.values(components)) {
			expect(component).toBeTruthy();
		}
	});
});

describe("the Q&A plugin's drafts", () => {
	it("start a new slot with a draft that sends an empty object, which the input schema takes", async () => {
		const plugin = await qaWebPlugin();

		const sent = plugin.web.toContent(plugin.web.emptyDraft());

		expect(sent).toEqual({});
		expect(plugin.shared.schemas.contentInput.safeParse(sent).success).toBe(true);
	});

	it("turn a stored slot's content into a draft and back to an empty object", async () => {
		const plugin = await qaWebPlugin();

		expect(plugin.web.toContent(plugin.web.toDraft({}))).toEqual({});
	});
});
