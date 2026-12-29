import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { createVuetify } from "vuetify";
import { nextTick } from "vue";
import { ratingWebPlugin } from "../support/plugin.js";
import { nameOf, numbersIn, plainText, spokenOn } from "../support/accessibility.js";
import { content, RATING_TYPE, studentQuestion } from "../support/fixtures.js";

/*
 * What a student sees of the sample type: a slider they can work with the
 * keyboard, named by the prompt, with what they chose in words.
 */

const NOTHING_CHOSEN = "No rating chosen yet.";
const ID_PREFIX = "rating";

const mounted: { unmount(): void }[] = [];

afterEach(() => {
	for (const wrapper of mounted.splice(0)) {
		wrapper.unmount();
	}
	document.body.replaceChildren();
});

/** Mounts the answer below a prompt, as the student's page does, keeping what it emits as the answer. */
async function mountAnswer(options: { value?: number; disabled?: boolean; changes?: Partial<typeof content> } = {}) {
	const { answer } = await ratingWebPlugin.web.loadStudentComponents();
	const prompt = document.createElement("div");
	prompt.id = `${ID_PREFIX}-prompt`;
	prompt.textContent = "How often do you revise?";
	const place = document.createElement("div");
	document.body.append(prompt, place);
	const wrapper = mount(answer, {
		props: {
			question: studentQuestion(options.changes),
			idPrefix: ID_PREFIX,
			disabled: options.disabled ?? false,
			modelValue: options.value === undefined ? null : { type: RATING_TYPE, value: options.value },
			"onUpdate:modelValue": (modelValue: unknown) => wrapper.setProps({ modelValue }),
		} as Record<string, unknown>,
		global: { plugins: [createVuetify()] },
		attachTo: place,
	});
	mounted.push(wrapper);
	const slider = () => wrapper.get("[role=slider]");
	return {
		wrapper,
		slider,
		text: () => plainText(wrapper.text()),
		emitted: () => (wrapper.emitted("update:modelValue") ?? []).map(([answerSent]) => answerSent),
		async press(key: string) {
			await slider().trigger("keydown", { key });
			await nextTick();
		},
	};
}

describe("answering a rating question", () => {
	it("is one slider over the scale, named by the question's prompt", async () => {
		const { wrapper, slider } = await mountAnswer({ value: 3 });

		expect(wrapper.findAll("[role=slider]")).toHaveLength(1);
		expect(nameOf(slider().element)).toContain("How often do you revise?");
		expect(slider().attributes()).toMatchObject({ "aria-valuemin": "1", "aria-valuemax": "5", "aria-valuenow": "3", tabindex: "0" });
	});

	it("shows what each end means and says it with the slider, not by place alone", async () => {
		const { slider, text } = await mountAnswer({ value: 3 });

		for (const label of ["Never", "Always"]) {
			expect(text()).toContain(label);
			expect(spokenOn(slider().element)).toContain(label);
		}
	});

	it("shows a label as the instructor typed it, never as HTML", async () => {
		const { wrapper, text } = await mountAnswer({ changes: { minimumLabel: "<b>Never</b>" } });

		expect(text()).toContain("<b>Never</b>");
		expect(wrapper.find("b").exists()).toBe(false);
	});

	it("moves by one with the arrow keys and to the ends with Home and End, never past them", async () => {
		const { slider, press, emitted } = await mountAnswer({ value: 3 });

		const moves = [
			["ArrowRight", 4],
			["ArrowLeft", 3],
			["ArrowUp", 4],
			["ArrowDown", 3],
			["End", 5],
			["ArrowRight", 5],
			["Home", 1],
			["ArrowLeft", 1],
		] as const;
		for (const [key, value] of moves) {
			await press(key);
			expect(emitted().at(-1), key).toEqual({ type: RATING_TYPE, value });
			expect(slider().attributes("aria-valuenow"), key).toBe(String(value));
		}
	});

	it("shows the chosen rating as a number, and follows it", async () => {
		const { text, press } = await mountAnswer({ value: 3 });
		expect(text()).not.toContain(NOTHING_CHOSEN);
		expect(numbersIn(text())).toContain(3);

		await press("ArrowRight");

		expect(numbersIn(text())).toContain(4);
	});

	it("starts with nothing chosen, says so, and sends nothing until the student acts", async () => {
		const { text, slider, emitted } = await mountAnswer();

		expect(text()).toContain(NOTHING_CHOSEN);
		expect(spokenOn(slider().element)).toContain(NOTHING_CHOSEN);
		expect(emitted()).toEqual([]);
		// The page asks the type what an untouched answer is; a number here would be sent as if it had been chosen.
		expect(ratingWebPlugin.web.emptyAnswer).toBeUndefined();
	});

	// The slider rests on the lowest value, and Vuetify's emits nothing for a move to where it already is.
	it("lets a student choose the lowest value, where the untouched slider rests, with Home", async () => {
		const { slider, press, emitted, text } = await mountAnswer();
		expect(slider().attributes("aria-valuenow")).toBe("1");

		await press("Home");

		expect(emitted().at(-1)).toEqual({ type: RATING_TYPE, value: 1 });
		expect(text()).not.toContain(NOTHING_CHOSEN);
	});

	it("cannot be changed once disabled, and still shows the rating", async () => {
		const { slider, press, emitted, text } = await mountAnswer({ value: 4, disabled: true });

		await press("ArrowRight");
		await press("Home");

		expect(emitted()).toEqual([]);
		expect(slider().attributes("tabindex")).toBe("-1");
		expect(numbersIn(text())).toContain(4);
	});
});

describe("a rating's feedback", () => {
	async function mountFeedback(value: number | null) {
		const { feedback } = await ratingWebPlugin.web.loadStudentComponents();
		const wrapper = mount(feedback, {
			props: {
				question: studentQuestion(),
				answer: value === null ? null : { type: RATING_TYPE, value },
				feedback: { type: RATING_TYPE, verdict: value === null ? "unanswered" : "ungraded", explanation: "" },
				idPrefix: ID_PREFIX,
			} as Record<string, unknown>,
			global: { plugins: [createVuetify()] },
		});
		mounted.push(wrapper);
		return plainText(wrapper.text());
	}

	it("shows the student their own rating", async () => {
		expect(numbersIn(await mountFeedback(4))).toContain(4);
	});

	it("shows no rating to a student who gave none", async () => {
		const text = await mountFeedback(null);

		expect(text).not.toContain("null");
		expect(text).not.toContain("undefined");
	});
});
