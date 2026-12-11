import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import MathsAnswer from "../../../src/components/MathsAnswer.vue";
import type { MockedAxios } from "../../questionFixtures";

// ADR-014, the student's page: a preview request that never gets a reply must
// not keep Send answer waiting, and a long reading scrolls in its own box
// rather than widening a 360px page.

vi.mock("@/content/mathlive", () => ({ loadMathLive: vi.fn(() => new Promise<void>(() => {})) }));
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const mockedAxios = axios as unknown as MockedAxios;
const vuetify = createVuetify({ components, directives });

const DEBOUNCE_MS = 600;
const STALL_MS = 8000;
const QUESTION_ID = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
const UNCHECKED = "We couldn't check how we read your answer. You can still send it.";

let wrapper: VueWrapper | undefined;

function mountAnswer(latex: string) {
	wrapper = mount(MathsAnswer, {
		props: {
			answerType: "someMathsType",
			questionId: QUESTION_ID,
			idPrefix: "q",
			modelValue: { type: "someMathsType", latex },
		},
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	return wrapper;
}

const blocked = () => {
	const emitted = wrapper!.emitted("update:blocked");
	return emitted ? (emitted[emitted.length - 1][0] as boolean) : false;
};

beforeEach(() => {
	vi.useFakeTimers();
	document.body.innerHTML = "";
	mockedAxios.post.mockReset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	vi.useRealTimers();
});

test("a preview that never replies gives up after 8 seconds, says so and lets the student send", async () => {
	mockedAxios.post.mockImplementation(() => new Promise(() => {}));
	mountAnswer("x+1");
	await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
	expect(blocked()).toBe(true);

	await vi.advanceTimersByTimeAsync(STALL_MS);

	expect(document.body.textContent).toContain(UNCHECKED);
	expect(blocked()).toBe(false);
});

test("a long reading sits in a box that scrolls on its own", async () => {
	mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "read", latex: "x+1" } });
	mountAnswer("x+1");
	await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
	await vi.advanceTimersByTimeAsync(0);

	const box = document.querySelector(".rich-text-scroll");
	expect(box).not.toBeNull();
});

test("the region's icons do not shrink beside a long sentence", async () => {
	mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "unreadable", reason: "Check it." } });
	mountAnswer("x^");
	await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
	await vi.advanceTimersByTimeAsync(0);

	expect(document.querySelector("[aria-live=polite] .v-icon")!.classList).toContain("flex-0-0");
});
