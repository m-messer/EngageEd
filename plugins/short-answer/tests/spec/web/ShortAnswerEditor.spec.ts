import { maxGroupsSchema } from "@engageed/plugin-sdk/maths";
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { nextTick, reactive } from "vue";
import { createVuetify } from "vuetify";
import { SHORT_ANSWER_MAX_ACCEPTED_ANSWERS, SHORT_ANSWER_MAX_LENGTH, shortAnswerAcceptedAnswerSchema, shortAnswerContentInputSchema } from "../../../src/index.js";
import { nameOf, plainText } from "../../support/accessibility.js";
import { HOSTILE_TEXTS } from "../../support/fixtures.js";
import { instructorComponent, keep, place, shortAnswerWebPlugin } from "../../support/web.js";

/*
 * The editor of a short answer question: a list of accepted answers named
 * "Accepted answer N", each with a remove button, from none (a poll) to the
 * most a question holds, "Add accepted answer", switches for "Case matters"
 * and "Ignore accents", and "Groups to show". Its fields carry the plugin's
 * own schemas as rules. The draft is read here through `toContent`.
 */

const CONTENT = { acceptedAnswers: ["carbon dioxide", "CO2"], caseSensitive: false, ignoreAccents: false, maxGroups: 10 };

function firstMessage(result: { success: boolean; error?: { issues: { message: string }[] } }): string {
	return result.success ? "" : (result.error?.issues[0]?.message ?? "");
}

async function mountEditor(options: { content?: typeof CONTENT; readonly?: boolean } = {}) {
	const plugin = await shortAnswerWebPlugin();
	const component = await instructorComponent("editor");
	let draft: unknown = reactive(plugin.web.toDraft(options.content ?? CONTENT) as object);
	const wrapper = keep(
		mount(component, {
			props: {
				modelValue: draft,
				idPrefix: "short",
				readonly: options.readonly ?? false,
				"onUpdate:modelValue": (changed: unknown) => {
					draft = changed;
					void wrapper.setProps({ modelValue: changed });
				},
			} as Record<string, unknown>,
			global: { plugins: [createVuetify()] },
			attachTo: place(),
		}),
	);
	const inputs = () => wrapper.findAll<HTMLInputElement>("input");
	function field(name: string) {
		const found = inputs().find((input) => nameOf(input.element) === name);
		if (found === undefined) {
			throw new Error(`The editor has no field labelled "${name}".`);
		}
		return found;
	}
	function button(name: string) {
		const found = wrapper.findAll<HTMLButtonElement>("button").find((candidate) => nameOf(candidate.element) === name);
		if (found === undefined) {
			throw new Error(`The editor has no button named "${name}".`);
		}
		return found;
	}
	const hasButton = (name: string) => wrapper.findAll("button").some((candidate) => nameOf(candidate.element) === name);
	return {
		wrapper,
		field,
		button,
		hasButton,
		content: () => plugin.web.toContent(draft) as { acceptedAnswers: string[]; caseSensitive: boolean; ignoreAccents: boolean; maxGroups: number },
		text: () => plainText(wrapper.text()),
		acceptedFields: () => inputs().filter((input) => nameOf(input.element).startsWith("Accepted answer ")),
	};
}

describe("editing a short answer question", () => {
	it("has a field for each accepted answer, named by its number, holding it", async () => {
		const { field, acceptedFields } = await mountEditor();

		expect(acceptedFields()).toHaveLength(2);
		expect(field("Accepted answer 1").element.value).toBe("carbon dioxide");
		expect(field("Accepted answer 2").element.value).toBe("CO2");
	});

	it("changes an accepted answer as it is typed", async () => {
		const { field, content } = await mountEditor();

		await field("Accepted answer 2").setValue("co 2");

		expect(content().acceptedAnswers).toEqual(["carbon dioxide", "co 2"]);
	});

	it("adds an empty accepted answer at the end, and moves focus to it", async () => {
		const { button, field, content, acceptedFields } = await mountEditor();

		await button("Add accepted answer").trigger("click");
		await nextTick();

		expect(acceptedFields()).toHaveLength(3);
		expect(content().acceptedAnswers).toEqual(["carbon dioxide", "CO2", ""]);
		expect(document.activeElement).toBe(field("Accepted answer 3").element);
	});

	it("removes the accepted answer its button names, and moves focus to the one that took its place", async () => {
		const { button, field, content } = await mountEditor({ content: { ...CONTENT, acceptedAnswers: ["a", "b", "c"] } });

		await button("Remove accepted answer 2").trigger("click");
		await nextTick();

		expect(content().acceptedAnswers).toEqual(["a", "c"]);
		expect(document.activeElement).toBe(field("Accepted answer 2").element);
	});

	it("moves focus to Add accepted answer when the last accepted answer is removed, so it is not lost to the page", async () => {
		const { button } = await mountEditor({ content: { ...CONTENT, acceptedAnswers: ["only"] } });

		await button("Remove accepted answer 1").trigger("click");
		await nextTick();
		await nextTick();

		expect(document.activeElement).toBe(button("Add accepted answer").element);
		expect(document.activeElement?.id).toBe("short-add-accepted");
	});

	it("says in a status message that an answer was removed", async () => {
		const { button, wrapper } = await mountEditor();

		await button("Remove accepted answer 1").trigger("click");
		await nextTick();

		const status = wrapper.findAll("[role=status], [aria-live]").map((element) => plainText(element.text()));
		expect(status.some((text) => text.includes("removed"))).toBe(true);
	});

	it("lets the last accepted answer go, which makes the question a poll, and says so", async () => {
		const { button, content, text, acceptedFields } = await mountEditor({ content: { ...CONTENT, acceptedAnswers: ["only"] } });
		expect(text().toLowerCase()).not.toContain("poll");

		await button("Remove accepted answer 1").trigger("click");
		await nextTick();

		expect(acceptedFields()).toHaveLength(0);
		expect(content().acceptedAnswers).toEqual([]);
		expect(shortAnswerContentInputSchema.safeParse(content()).success).toBe(true);
		expect(text().toLowerCase()).toContain("poll");
	});

	it("starts a poll with no accepted answer fields and can add one", async () => {
		const { button, acceptedFields } = await mountEditor({ content: { ...CONTENT, acceptedAnswers: [] } });
		expect(acceptedFields()).toHaveLength(0);

		await button("Add accepted answer").trigger("click");
		await nextTick();

		expect(acceptedFields()).toHaveLength(1);
	});

	it("stops adding at the most a question holds, and says why", async () => {
		const full = Array.from({ length: SHORT_ANSWER_MAX_ACCEPTED_ANSWERS }, (_, index) => `answer ${index}`);
		const { button, content, text } = await mountEditor({ content: { ...CONTENT, acceptedAnswers: full } });

		expect(button("Add accepted answer").element.disabled).toBe(true);
		await button("Add accepted answer").trigger("click");

		expect(content().acceptedAnswers).toHaveLength(SHORT_ANSWER_MAX_ACCEPTED_ANSWERS);
		expect(text()).toContain(String(SHORT_ANSWER_MAX_ACCEPTED_ANSWERS));
	});

	it("allows adding one fewer than the most", async () => {
		const almost = Array.from({ length: SHORT_ANSWER_MAX_ACCEPTED_ANSWERS - 1 }, (_, index) => `answer ${index}`);
		const { button } = await mountEditor({ content: { ...CONTENT, acceptedAnswers: almost } });

		expect(button("Add accepted answer").element.disabled).toBe(false);
	});

	it("shows what the schema says of an empty accepted answer", async () => {
		const { field, text } = await mountEditor();

		await field("Accepted answer 1").setValue("");

		expect(text()).toContain(firstMessage(shortAnswerAcceptedAnswerSchema.safeParse("")));
	});

	it("shows what the schema says of one that is too long", async () => {
		const { field, text } = await mountEditor();
		const tooLong = "x".repeat(SHORT_ANSWER_MAX_LENGTH + 1);

		await field("Accepted answer 1").setValue(tooLong);

		expect(text()).toContain(firstMessage(shortAnswerAcceptedAnswerSchema.safeParse(tooLong)));
	});

	it("has switches for \"Case matters\" and \"Ignore accents\", off for a new question, that change the content", async () => {
		const { field, content } = await mountEditor();
		expect(field("Case matters").element.checked).toBe(false);
		expect(field("Ignore accents").element.checked).toBe(false);

		await field("Case matters").setValue(true);
		expect(content().caseSensitive).toBe(true);
		expect(content().ignoreAccents).toBe(false);

		await field("Ignore accents").setValue(true);
		expect(content().ignoreAccents).toBe(true);
	});

	it("shows the switches of a stored question as they were saved", async () => {
		const { field } = await mountEditor({ content: { ...CONTENT, caseSensitive: true, ignoreAccents: true } });

		expect(field("Case matters").element.checked).toBe(true);
		expect(field("Ignore accents").element.checked).toBe(true);
	});

	it("has a number field \"Groups to show\" holding the question's, which changes the content as a number", async () => {
		const { field, content } = await mountEditor({ content: { ...CONTENT, maxGroups: 6 } });
		expect(field("Groups to show").element.value).toBe("6");

		await field("Groups to show").setValue("8");

		expect(content().maxGroups).toBe(8);
	});

	it.each(["0", "51", ""])("shows what the shared schema says of %j groups to show", async (typed) => {
		const { field, text } = await mountEditor();

		await field("Groups to show").setValue(typed);

		const expected = firstMessage(maxGroupsSchema.safeParse(typed === "" ? undefined : Number(typed)));
		expect(expected).not.toBe("");
		expect(text()).toContain(expected);
	});

	it("cannot be changed once read-only, and still shows everything", async () => {
		const { wrapper, button, field, hasButton, acceptedFields } = await mountEditor({ readonly: true });

		expect(acceptedFields().every((input) => input.element.readOnly || input.element.disabled)).toBe(true);
		expect(field("Accepted answer 1").element.value).toBe("carbon dioxide");
		for (const label of ["Case matters", "Ignore accents"]) {
			// Vuetify fades a disabled input's persistent hint below AA contrast, so these switches are read-only
			// (as MCQ's checkboxes are), not disabled: what matters is that a click changes nothing.
			const switchInput = field(label);
			const before = switchInput.element.checked;
			const lockedByAttribute =
				switchInput.element.disabled ||
				switchInput.element.readOnly ||
				switchInput.attributes("aria-disabled") === "true" ||
				switchInput.attributes("aria-readonly") === "true";

			expect(lockedByAttribute).toBe(true);
			await switchInput.trigger("click");
			expect(switchInput.element.checked).toBe(before);
		}
		expect(button("Add accepted answer").element.disabled).toBe(true);
		expect(hasButton("Remove accepted answer 1") && button("Remove accepted answer 1").element.disabled).toBe(true);
		expect(wrapper.emitted("update:modelValue") ?? []).toEqual([]);
	});

	it("keeps the switches enabled but read-only, as a disabled switch's hint is too faint to read", async () => {
		const { field } = await mountEditor({ readonly: true });

		for (const label of ["Case matters", "Ignore accents"]) {
			expect(field(label).element.disabled).toBe(false);
			expect(field(label).attributes("aria-readonly")).toBe("true");
		}
	});

	it.each(HOSTILE_TEXTS)("holds the accepted answer %s as typed text", async (hostile) => {
		const { wrapper, field } = await mountEditor({ content: { ...CONTENT, acceptedAnswers: [hostile] } });

		expect(field("Accepted answer 1").element.value).toBe(hostile);
		expect(wrapper.find("img").exists()).toBe(false);
	});
});
