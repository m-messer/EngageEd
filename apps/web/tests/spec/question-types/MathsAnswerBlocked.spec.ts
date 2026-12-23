import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import MathInput from "../../../src/components/MathInput.vue";
import { mathsExpressionWebPlugin } from "@engageed/plugin-maths-expression/web";
import { mcqWebPlugin } from "@engageed/plugin-mcq/web";
import { stackWebPlugin } from "@engageed/plugin-stack/web";
import type { MockedAxios } from "../../questionFixtures";
import { uuid } from "../../questionFixtures";
import type { MathsExpressionStudentQuestion } from "@engageed/plugin-maths-expression";
import type { StackStudentQuestion } from "@engageed/plugin-stack";

const { answer: McqAnswer } = await mcqWebPlugin.web.loadStudentComponents();
const { answer: MathsExpressionAnswer } = await mathsExpressionWebPlugin.web.loadStudentComponents();
const { answer: StackAnswer } = await stackWebPlugin.web.loadStudentComponents();

// ADR-014: both maths types' answer components pass the preview's `blocked`
// state up to the shell as `update:blocked`, and ask about their own
// question. A multiple-choice answer has no preview and never emits it.

vi.mock("@/content/mathlive", () => ({ loadMathLive: vi.fn(() => new Promise<void>(() => {})) }));
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const mockedAxios = axios as unknown as MockedAxios;

const vuetify = createVuetify({ components, directives });

const UNREADABLE = "We can't read this as maths yet. Check for a missing number, bracket or symbol.";

const mathsExpressionQuestion: MathsExpressionStudentQuestion = { id: uuid(1), type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify x plus x.", content: {} };
const stackQuestion: StackStudentQuestion = { id: uuid(2), type: "io.github.m-messer.engageed.stack", prompt: "Write two x plus one.", content: {} };

let wrapper: VueWrapper | undefined;

beforeEach(() => {
	vi.useFakeTimers();
	mockedAxios.post.mockReset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
	vi.useRealTimers();
});

const blocked = (mounted: VueWrapper) => (mounted.emitted("update:blocked") ?? []).map(([value]) => value);

describe.each([
	["io.github.m-messer.engageed.maths-expression", MathsExpressionAnswer, mathsExpressionQuestion],
	["io.github.m-messer.engageed.stack", StackAnswer, stackQuestion],
] as const)("the %s answer component", (type, Answer, question) => {
	function mountAnswer(latex: string) {
		wrapper = mount(Answer, {
			props: {
				question,
				idPrefix: "q",
				modelValue: { type, latex },
				"onUpdate:modelValue": (value: { type: string, latex: string }) => wrapper!.setProps({ modelValue: value }),
			} as never,
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		return wrapper;
	}

	test("previews its own question's answer", async () => {
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "read", latex: "x" } });
		mountAnswer("x");

		await vi.advanceTimersByTimeAsync(600);

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect(mockedAxios.post.mock.calls[0][0]).toBe("/api/participants/me/preview");
		expect(mockedAxios.post.mock.calls[0][1]).toStrictEqual({ questionId: question.id, latex: "x" });
	});

	test("emits update:blocked true while the preview is pending or unreadable, and false once it reads", async () => {
		mockedAxios.post
			.mockResolvedValueOnce({ status: 200, data: { status: "unreadable", reason: UNREADABLE } })
			.mockResolvedValueOnce({ status: 200, data: { status: "read", latex: "x^2" } });
		const mounted = mountAnswer("");

		await mounted.findComponent(MathInput).vm.$emit("update:modelValue", "x^");
		await vi.advanceTimersByTimeAsync(0);
		expect(blocked(mounted).at(-1), "pending").toBe(true);
		await vi.advanceTimersByTimeAsync(600);
		expect(blocked(mounted).at(-1), "unreadable").toBe(true);

		await mounted.findComponent(MathInput).vm.$emit("update:modelValue", "x^2");
		await vi.advanceTimersByTimeAsync(600);

		expect(blocked(mounted).at(-1), "read").toBe(false);
	});
});

describe("the multiple-choice answer component", () => {
	test("never emits update:blocked", async () => {
		const mounted = mount(McqAnswer, {
			props: {
				question: { id: uuid(3), type: "io.github.m-messer.engageed.mcq", prompt: "Pick", content: { allowMultiple: false, options: [{ id: uuid(11), text: "Red" }, { id: uuid(12), text: "Blue" }] } },
				idPrefix: "q",
				modelValue: { type: "io.github.m-messer.engageed.mcq", optionIds: [] },
			},
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});

		await mounted.findAll("input[type=radio]")[1].setValue(true);
		await vi.advanceTimersByTimeAsync(5000);

		expect(mounted.emitted("update:blocked")).toBeUndefined();
		expect(mockedAxios.post).not.toHaveBeenCalled();
		mounted.unmount();
	});
});
