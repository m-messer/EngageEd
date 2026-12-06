import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import MathInput from "../../../src/components/MathInput.vue";
import MathsAnswer from "../../../src/components/MathsAnswer.vue";

// MathsAnswer is a student's answer as LaTeX to a question type whose answer
// is maths: the maths input, named by the prompt the shell shows above it,
// sending the answer under the type it is given. It never names a question
// type itself. MathLive never loads here, so the input's placeholder stands in.

vi.mock("@/content/mathlive", () => ({ loadMathLive: vi.fn(() => new Promise<void>(() => {})) }));

const vuetify = createVuetify({ components, directives });

let wrapper: VueWrapper | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
});

function mountAnswer(props: Record<string, unknown>) {
	wrapper = mount(MathsAnswer, {
		props: { answerType: "someMathsType", idPrefix: "q", modelValue: { type: "someMathsType", latex: "x+1" }, ...props },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	return wrapper;
}

describe("MathsAnswer", () => {
	test("shows the answer's LaTeX in a maths input named by the prompt", () => {
		const answer = mountAnswer({});

		const input = answer.findComponent(MathInput);
		expect(input.props("modelValue")).toBe("x+1");
		expect(input.props("labelledby")).toBe("q-prompt");
		expect(input.props("readonly")).toBe(false);
	});

	test("sends what is typed as LaTeX under the type it is given", async () => {
		const answer = mountAnswer({ answerType: "anotherMathsType", modelValue: { type: "anotherMathsType", latex: "" } });

		await answer.findComponent(MathInput).vm.$emit("update:modelValue", "2x");

		expect(answer.emitted("update:modelValue")).toEqual([[{ type: "anotherMathsType", latex: "2x" }]]);
	});

	test("shows an answer already sent read-only when disabled", () => {
		const answer = mountAnswer({ disabled: true });

		expect(answer.findComponent(MathInput).props("readonly")).toBe(true);
	});
});
