import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sharedPlugin } from "../support/plugin.js";
import { shortAnswerWebPlugin } from "../support/web.js";
import { SHORT_ANSWER_TYPE, shortAnswerAcceptedAnswerSchema, shortAnswerContentInputSchema } from "../../src/index.js";
import { maxGroupsSchema } from "@engageed/plugin-sdk/maths";

/*
 * F16, slice 3: the short answer plugin's web entry, `shortAnswerWebPlugin`
 * from `defineWebPlugin`, beside the shared part's manifest and type. Its
 * drafts hold what the editor changes, and `toContent` turns one into the
 * content the shared input schema checks, so a draft is read here only
 * through `toContent` and `toDraft`.
 */

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function messageOf(result: { success: boolean; error?: { issues: { message: string }[] } }): string | undefined {
	return result.success ? undefined : result.error?.issues[0]?.message;
}

describe("the short answer plugin's web entry", () => {
	it("has the shared plugin's manifest and type, and the label and noun the menus show", async () => {
		const plugin = await shortAnswerWebPlugin();

		expect(plugin.manifest).toEqual(sharedPlugin().manifest);
		expect(plugin.type).toBe(SHORT_ANSWER_TYPE);
		expect(plugin.web.label).toBe("Short answer");
		expect(plugin.web.noun).toBe("short answer question");
	});

	it("starts a student's answer as empty text", async () => {
		const plugin = await shortAnswerWebPlugin();

		expect(plugin.web.emptyAnswer?.()).toEqual({ text: "" });
	});

	it("loads the student's two components: answer and feedback", async () => {
		const plugin = await shortAnswerWebPlugin();

		const components = await plugin.web.loadStudentComponents();

		expect(Object.keys(components).sort()).toEqual(["answer", "feedback"]);
		for (const component of Object.values(components)) {
			expect(component).toBeTruthy();
		}
	});

	it("loads the instructor's three components: summary, editor and results", async () => {
		const plugin = await shortAnswerWebPlugin();

		const components = await plugin.web.loadInstructorComponents();

		expect(Object.keys(components).sort()).toEqual(["editor", "results", "summary"]);
		for (const component of Object.values(components)) {
			expect(component).toBeTruthy();
		}
	});

	it("builds with the shared and server entries, then the web entry, then the type check of its components", () => {
		const manifest = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };

		expect(manifest.scripts.build).toBe("rm -rf dist && tsc -p tsconfig.build.json && vite build && vue-tsc -p tsconfig.web.json");
	});
});

describe("the short answer plugin's drafts", () => {
	it("turn a stored question's content into a draft and back to the same content to send", async () => {
		const plugin = await shortAnswerWebPlugin();
		const content = { acceptedAnswers: ["Paris", "la ville lumière"], caseSensitive: true, ignoreAccents: true, maxGroups: 4 };

		expect(plugin.web.toContent(plugin.web.toDraft(content))).toEqual(content);
	});

	it("keeps the accepted answers in the instructor's order, spelling and number", async () => {
		const plugin = await shortAnswerWebPlugin();
		const content = { acceptedAnswers: ["b", "A", "  c  "], caseSensitive: false, ignoreAccents: false, maxGroups: 10 };

		const sent = plugin.web.toContent(plugin.web.toDraft(content)) as { acceptedAnswers: string[] };

		expect(sent.acceptedAnswers).toEqual(["b", "A", "  c  "]);
	});

	it("make a poll's draft send no accepted answers", async () => {
		const plugin = await shortAnswerWebPlugin();
		const content = { acceptedAnswers: [], caseSensitive: false, ignoreAccents: false, maxGroups: 10 };

		const sent = plugin.web.toContent(plugin.web.toDraft(content));

		expect(sent).toEqual(content);
		expect(shortAnswerContentInputSchema.safeParse(sent).success).toBe(true);
	});

	it("do not share their lists with the content they were made from", async () => {
		const plugin = await shortAnswerWebPlugin();
		const content = { acceptedAnswers: ["Paris"], caseSensitive: false, ignoreAccents: false, maxGroups: 10 };

		const draft = plugin.web.toDraft(content);
		content.acceptedAnswers.push("Lyon");

		expect((plugin.web.toContent(draft) as { acceptedAnswers: string[] }).acceptedAnswers).toEqual(["Paris"]);
	});

	it("turn a number field's text into a number, and an empty field into NaN for the schema to refuse", async () => {
		const plugin = await shortAnswerWebPlugin();
		const draft = plugin.web.toDraft({ acceptedAnswers: ["Paris"], caseSensitive: false, ignoreAccents: false, maxGroups: 10 }) as { maxGroups: number | string };

		draft.maxGroups = "7";
		expect((plugin.web.toContent(draft) as { maxGroups: number }).maxGroups).toBe(7);

		draft.maxGroups = "";
		const sent = plugin.web.toContent(draft) as { maxGroups: number };
		expect(sent.maxGroups).toBeNaN();
		expect(messageOf(shortAnswerContentInputSchema.safeParse(sent))).toBe(messageOf(maxGroupsSchema.safeParse(Number.NaN)));
	});

	it("start a new question with an empty accepted answer, which the input schema refuses with its own message", async () => {
		const plugin = await shortAnswerWebPlugin();

		const result = shortAnswerContentInputSchema.safeParse(plugin.web.toContent(plugin.web.emptyDraft()));

		expect(result.success).toBe(false);
		expect(messageOf(result)).toBe(messageOf(shortAnswerAcceptedAnswerSchema.safeParse("")));
		expect(messageOf(result)).toBeTruthy();
	});

	it("start each new question with a draft of its own", async () => {
		const plugin = await shortAnswerWebPlugin();

		const first = plugin.web.emptyDraft() as { maxGroups: number | string };
		first.maxGroups = 3;

		expect(plugin.web.toContent(plugin.web.emptyDraft())).not.toEqual(plugin.web.toContent(first));
	});

	it("start with the options off and the default groups to show, so only the accepted answer fails", async () => {
		const plugin = await shortAnswerWebPlugin();

		const sent = plugin.web.toContent(plugin.web.emptyDraft()) as Record<string, unknown>;

		expect(sent.caseSensitive).toBe(false);
		expect(sent.ignoreAccents).toBe(false);
		expect(maxGroupsSchema.safeParse(sent.maxGroups).success).toBe(true);
	});
});
