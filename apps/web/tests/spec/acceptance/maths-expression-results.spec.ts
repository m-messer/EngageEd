import { type QuestionResultsEnvelope as Results, questionResultsEnvelopeSchema } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import QuestionResults from "../../../src/components/QuestionResults.vue";
import type { SessionWatchHandlers } from "../../../src/realtime/sessionSocket";
import { resetAuth, setUser } from "../../../src/stores/auth";
import {
	accessibleName,
	byId,
	mathsExpressionQuestion,
	type MockedAxios,
	mountRoute,
	settle,
	stubVisualViewport,
	uuid,
	vuetify,
	week3,
} from "../../questions";
import { mathsOf, renderedMaths } from "../../renderedMaths";
import { httpError, instructor } from "../../utils";

// F12, the instructor's side of a "Maths expression" question outside the
// editor, written from the acceptance criteria and the shared contract
// (`mathsExpressionResultsSchema`) before the web type exists.
//
// - Criterion 1: the question list shows each accepted answer as maths
//   (MathsLatex), never as Markdown.
// - Criterion 7: the results are the core GroupedResults panel: the groups by
//   count, each with its maths and its count in text, the correct ones marked
//   "Correct" in words, then Other, checking and could not check; "Groups to
//   show" starts at the question's maxGroups. The session page shows it for a
//   maths question on screen.
//
// Only the network (axios), the session socket and the speech engine are
// stand-ins.

vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const live = vi.hoisted(() => ({ watches: [] as { sessionId: string, handlers: SessionWatchHandlers }[] }));

vi.mock("../../../src/realtime/sessionSocket", () => ({
	watchSession: (sessionId: string, handlers: SessionWatchHandlers) => {
		live.watches.push({ sessionId, handlers });
		return () => undefined;
	},
}));

vi.mock("qrcode", () => ({ default: { toString: async () => "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>" } }));

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

const SESSION_ID = uuid(900);

const text = (element: Element | null) => element?.textContent?.replace(/\s+/g, " ").trim() ?? "";

/** The field with exactly this accessible name. */
function inputNamed(name: string): HTMLInputElement | undefined {
	return [...document.querySelectorAll<HTMLInputElement>("input")].find((input) => accessibleName(input) === name);
}

/** Results for `question` as the API sends them: five groups by count, the first and the fourth correct. */
function groupedResults(questionId: string): Results {
	return questionResultsEnvelopeSchema.parse({
		sessionId: SESSION_ID,
		questionId,
		type: "io.github.m-messer.engageed.maths-expression",
		version: 3,
		responseCount: 20,
		groups: [
			{ id: uuid(501), latex: "2x", count: 7, correct: true },
			{ id: uuid(502), latex: "3x", count: 4, correct: false },
			{ id: uuid(503), latex: "x^2", count: 3, correct: false },
			{ id: uuid(504), latex: "x+x", count: 2, correct: true },
			{ id: uuid(505), latex: "\\frac{x}{2}", count: 1, correct: false },
		],
		otherCount: 1,
		checkingCount: 1,
		uncheckedCount: 1,
	});
}

let wrapper: VueWrapper | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	live.watches.length = 0;
	resetAuth();
	setUser(instructor);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("criterion 1: the question list shows a maths expression question's accepted answers as maths", () => {
	test("each accepted answer renders with KaTeX, and none as Markdown", async () => {
		const question = mathsExpressionQuestion(1, { prompt: "Write one half times a b c.", content: { acceptedAnswers: ["\\frac{1}{2}abc", "a*b*c"], maxGroups: 10 } });
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === `/api/collections/${week3.id}`) {
				return { status: 200, data: { collection: week3 } };
			}
			if (url === `/api/collections/${week3.id}/questions`) {
				return { status: 200, data: { questions: [question] } };
			}
			throw httpError(404, { error: "Not found." }, url);
		});
		wrapper = await mountRoute(`/collections/${week3.id}`);

		const item = [...document.querySelectorAll("li")].find((element) => text(element).includes("Write one half times a b c."));
		expect(item, "the question's item in the list").toBeDefined();
		await vi.waitFor(() => expect(renderedMaths(item!)).toEqual(mathsOf("\\frac{1}{2}abc", "a*b*c")), { timeout: 5000, interval: 20 });
		// Markdown would have made emphasis of "*b*".
		expect(item!.querySelector("em, strong")).toBeNull();
	});
});

describe("criterion 7: the results of a maths expression question", () => {
	function mountResults(maxGroups: number) {
		const question = mathsExpressionQuestion(1, { content: { maxGroups } });
		wrapper = mount(QuestionResults, {
			props: { question, number: 1, open: true, results: groupedResults(question.id), loading: false, error: "" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		return wrapper;
	}

	test("show the groups to the question's maxGroups, each as maths with its count, correct ones marked, the rest in Other", async () => {
		mountResults(3);
		await settle();

		expect(inputNamed("Groups to show")?.value).toBe("3");
		await vi.waitFor(() => expect(renderedMaths(byId("question-results"))).toEqual(mathsOf("2x", "3x", "x^2")), { timeout: 5000, interval: 20 });
		const region = text(byId("question-results"));
		expect(region).toContain("20 responses");
		expect(region).toContain("7 (35%)");
		expect(region).toContain("4 (20%)");
		expect(region).toContain("3 (15%)");
		expect(region).toMatch(/Correct/);
		// The two groups beyond the third fold into Other with the answer in no group: 2 + 1 + 1.
		expect(region).toMatch(/Other\s*,?\s*4 \(20%\)/);
		expect(region).toMatch(/Checking:\s*1/);
		expect(region).toMatch(/Could not check:\s*1/);
	});

	test("start from a different question's own maxGroups", async () => {
		mountResults(5);
		await settle();

		expect(inputNamed("Groups to show")?.value).toBe("5");
		await vi.waitFor(() => expect(renderedMaths(byId("question-results"))).toEqual(mathsOf("2x", "3x", "x^2", "x+x", "\\frac{x}{2}")), { timeout: 5000, interval: 20 });
	});

	test("the session page shows them for the maths question on screen", async () => {
		const question = mathsExpressionQuestion(1, { prompt: "Simplify x plus x.", content: { maxGroups: 2 } });
		const results = groupedResults(question.id);
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === `/api/sessions/${SESSION_ID}`) {
				return {
					status: 200,
					data: {
						session: {
							id: SESSION_ID,
							collectionId: week3.id,
							collectionTitle: week3.title,
							joinCode: "K7PX3M",
							status: "live",
							currentQuestionId: question.id,
							questionPhase: "open",
							answerRevealed: false,
							resultsShown: false,
							startedAt: "2026-11-17T10:00:00.000Z",
							endedAt: null,
							updatedAt: "2026-11-17T10:00:00.000Z",
							qa: { enabled: false, perMinute: 5 },
						},
					},
				};
			}
			if (url === `/api/collections/${week3.id}/questions`) {
				return { status: 200, data: { questions: [question] } };
			}
			if (url === `/api/sessions/${SESSION_ID}/questions/${question.id}/results`) {
				return { status: 200, data: { results, question } };
			}
			throw httpError(404, { error: "Not found." }, url);
		});
		wrapper = await mountRoute(`/sessions/${SESSION_ID}`);

		await vi.waitFor(() => expect(renderedMaths(byId("question-results"))).toEqual(mathsOf("2x", "3x")), { timeout: 5000, interval: 20 });
		expect(inputNamed("Groups to show")?.value).toBe("2");
		const region = text(byId("question-results"));
		expect(region).toContain("Simplify x plus x.");
		expect(region).toContain("7 (35%)");
		expect(region).not.toContain("Results for this question type cannot be shown.");
	});
});
