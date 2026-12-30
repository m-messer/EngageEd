import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { createVuetify } from "vuetify";
import { SHORT_ANSWER_TYPE } from "../../../src/index.js";
import { nameOf, spokenOn } from "../../support/accessibility.js";
import { answerOf, HOSTILE_TEXTS, studentQuestion } from "../../support/fixtures.js";
import { withMarkedKit } from "../../support/hostKit.js";
import { keep, place, studentComponent } from "../../support/web.js";

/*
 * What a student sees of a short answer question: one text field named by
 * the prompt the shell shows above it, limited to the answer's length, that
 * sends what they type as text and lets Enter send it. The accepted answers
 * are never among the props, so they cannot be on the page (AC2). The
 * student's text is plain text (AC7). Layout at 360px is checked in the
 * browser by e2e/specs, where axe runs.
 */

const ID_PREFIX = "short";

interface Options {
	text?: string;
	disabled?: boolean;
	maxLength?: number;
	question?: Record<string, unknown>;
	kit?: boolean;
}

/** Mounts the answer below a prompt inside a form, as the student's page does, keeping what it emits as the answer. */
async function mountAnswer(options: Options = {}) {
	const answer = await studentComponent("answer");
	const form = document.createElement("form");
	const prompt = document.createElement("div");
	prompt.id = `${ID_PREFIX}-prompt`;
	prompt.textContent = "Name the gas plants take in.";
	const target = document.createElement("div");
	form.append(prompt, target);
	place().append(form);
	const wrapper = keep(
		mount(answer, {
			props: {
				question: options.question ?? studentQuestion(options.maxLength),
				idPrefix: ID_PREFIX,
				disabled: options.disabled ?? false,
				modelValue: answerOf(options.text ?? ""),
				"onUpdate:modelValue": (modelValue: unknown) => wrapper.setProps({ modelValue }),
			} as Record<string, unknown>,
			global: { plugins: [createVuetify()], ...(options.kit ? withMarkedKit : {}) },
			attachTo: target,
		}),
	);
	const input = () => wrapper.get<HTMLInputElement>("input");
	return {
		wrapper,
		form,
		input,
		emitted: () => (wrapper.emitted("update:modelValue") ?? []).map(([sent]) => sent),
	};
}

describe("answering a short answer question", () => {
	it("is one text field, named by the question's prompt", async () => {
		const { wrapper, input } = await mountAnswer();

		expect(wrapper.findAll("input")).toHaveLength(1);
		expect(input().attributes("type") ?? "text").toBe("text");
		expect(nameOf(input().element)).toContain("Name the gas plants take in.");
	});

	it("shows the answer already given", async () => {
		const { input } = await mountAnswer({ text: "carbon dioxide" });

		expect(input().element.value).toBe("carbon dioxide");
	});

	it("limits the text to the question's length and shows a counter of it", async () => {
		const { wrapper, input } = await mountAnswer({ maxLength: 40 });

		expect(input().attributes("maxlength")).toBe("40");
		expect(wrapper.text()).toContain("40");
	});

	it("also says the limit in words the field is described by, so the counter is not the only sign of it", async () => {
		const { input } = await mountAnswer({ maxLength: 40 });

		expect(spokenOn(input().element)).toContain("40");
	});

	it("leaves a phone no capital, correction or spell check to change what was typed", async () => {
		const { input } = await mountAnswer();

		expect(input().attributes("autocapitalize")).toBe("off");
		expect(input().attributes("autocorrect")).toBe("off");
		expect(input().attributes("spellcheck")).toBe("false");
	});

	it("sends what is typed as the answer, as text under the question type", async () => {
		const { input, emitted } = await mountAnswer();

		await input().setValue("Carbon dioxide");

		expect(emitted().at(-1)).toEqual({ type: SHORT_ANSWER_TYPE, text: "Carbon dioxide" });
	});

	it("sends an emptied field as empty text, not as no answer", async () => {
		const { input, emitted } = await mountAnswer({ text: "oxygen" });

		await input().setValue("");

		expect(emitted().at(-1)).toEqual({ type: SHORT_ANSWER_TYPE, text: "" });
	});

	it("leaves Enter to the form around it, so it sends the answer as the other types do", async () => {
		const { input, form, wrapper } = await mountAnswer({ text: "oxygen" });

		const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		input().element.dispatchEvent(event);

		expect(event.defaultPrevented).toBe(false);
		expect(input().element.form).toBe(form);
		expect(wrapper.element.querySelector("form")).toBeNull();
		expect(wrapper.element.querySelector("button[type=submit]")).toBeNull();
	});

	it("cannot be changed once disabled, and still shows the answer", async () => {
		const { input, emitted } = await mountAnswer({ text: "oxygen", disabled: true });

		expect(input().element.value).toBe("oxygen");
		expect(input().element.disabled || input().element.readOnly).toBe(true);
		await input().setValue("nitrogen").catch(() => undefined);

		expect(emitted()).toEqual([]);
	});

	it("drops the length hint and the counter once disabled, as Vuetify fades them below AA contrast and nothing can be typed", async () => {
		const { wrapper } = await mountAnswer({ text: "oxygen", disabled: true });

		expect(wrapper.text()).not.toContain("characters");
		expect(wrapper.find(".v-counter").exists()).toBe(false);
	});

	it("never shows an accepted answer, even if one were among the question's content", async () => {
		const question = { ...studentQuestion(), content: { maxLength: 60, acceptedAnswers: ["SECRET ANSWER"] } };

		const { wrapper } = await mountAnswer({ question });

		expect(wrapper.html()).not.toContain("SECRET ANSWER");
	});

	it.each(HOSTILE_TEXTS)("shows the text %s as typed, never as markup, maths or through the app's renderers", async (hostile) => {
		const { wrapper, input } = await mountAnswer({ text: hostile, kit: true });

		expect(input().element.value).toBe(hostile);
		expect(wrapper.find("img").exists()).toBe(false);
		expect(wrapper.find("[data-kit]").exists()).toBe(false);
		expect(document.body.querySelector("img")).toBeNull();
	});
});
