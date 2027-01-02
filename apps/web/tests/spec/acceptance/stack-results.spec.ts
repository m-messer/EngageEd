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
	type MockedAxios,
	mountRoute,
	settle,
	stackQuestion,
	stubVisualViewport,
	uuid,
	vuetify,
	week3,
} from "../../questions";
import { mathsOf, renderedMaths } from "../../renderedMaths";
import { httpError, instructor } from "../../utils";

// F12, the instructor's side of a "STACK question" outside the editor,
// written from the acceptance criteria and the shared contract
// (`stackResultsSchema`) before the web type exists, on the model of
// maths-expression-results.spec.ts.
//
// - The question list shows the teacher answer as maths (MathsLatex), never
//   as Markdown, with the answer test by its editor label ("Equivalent",
//   "Equal up to order", "Factorised" or "Expanded"), never by STACK's name.
// - The results are the core GroupedResults panel, as for a maths
//   expression question: "Groups to show" starts at the question's
//   maxGroups, the groups beyond it fold into Other. The session page shows
//   it for a STACK question on screen.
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

/** Results for `questionId` as the API sends them: four groups by count, the first correct. */
function groupedResults(questionId: string): Results {
	return questionResultsEnvelopeSchema.parse({
		sessionId: SESSION_ID,
		questionId,
		type: "io.github.m-messer.engageed.stack",
		version: 3,
		responseCount: 20,
		groups: [
			{ id: uuid(501), latex: "2x+1", count: 8, correct: true },
			{ id: uuid(502), latex: "3x", count: 5, correct: false },
			{ id: uuid(503), latex: "x^2", count: 3, correct: false },
			{ id: uuid(504), latex: "\\frac{x}{2}", count: 1, correct: false },
		],
		otherCount: 1,
		checkingCount: 1,
		uncheckedCount: 1,
	});
}

/** Serves the collection page with these questions. */
function serveCollection(questions: unknown[]) {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		if (url === `/api/collections/${week3.id}/questions`) {
			return { status: 200, data: { questions } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

/** The list item of the question with this prompt. */
function itemWith(prompt: string): Element {
	const item = [...document.querySelectorAll("li")].find((element) => text(element).includes(prompt));
	expect(item, "the question's item in the list").toBeDefined();
	return item!;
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

describe("the question list shows a STACK question's teacher answer and answer test", () => {
	test("the teacher answer renders with KaTeX, not as Markdown", async () => {
		serveCollection([stackQuestion(1, { prompt: "Write one half times a b c.", content: { teacherAnswer: "\\frac{1}{2}*a*b*c" } })]);
		wrapper = await mountRoute(`/collections/${week3.id}`);

		const item = itemWith("Write one half times a b c.");
		await vi.waitFor(() => expect(renderedMaths(item)).toEqual(mathsOf("\\frac{1}{2}*a*b*c")), { timeout: 5000, interval: 20 });
		// Markdown would have made emphasis of "*a*".
		expect(item.querySelector("em, strong")).toBeNull();
		expect(text(item)).toMatch(/Teacher answer/);
	});

	test.each([
		["AlgEquiv", "Equivalent"],
		["EqualComAss", "Equal up to order"],
		["FacForm", "Factorised"],
		["Expanded", "Expanded"],
	] as const)("the answer test %s shows as \"%s\"", async (answerTest, label) => {
		serveCollection([stackQuestion(1, { prompt: "Write two x plus one.", content: { answerTest } })]);
		wrapper = await mountRoute(`/collections/${week3.id}`);

		const item = itemWith("Write two x plus one.");
		await vi.waitFor(() => expect(renderedMaths(item)).toEqual(mathsOf("2x+1")), { timeout: 5000, interval: 20 });
		expect(text(item)).toMatch(new RegExp(`(^|[^A-Za-z])${label}([^A-Za-z]|$)`));
		for (const name of ["AlgEquiv", "EqualComAss", "FacForm"]) {
			expect(text(item)).not.toContain(name);
		}
	});
});

describe("the results of a STACK question", () => {
	function mountResults(maxGroups: number) {
		const question = stackQuestion(1, { content: { maxGroups } });
		wrapper = mount(QuestionResults, {
			props: { question, number: 1, open: true, results: groupedResults(question.id), loading: false, error: "" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		return wrapper;
	}

	test("show the groups to the question's maxGroups, each as maths with its count, the correct one marked, the rest in Other", async () => {
		mountResults(2);
		await settle();

		expect(inputNamed("Groups to show")?.value).toBe("2");
		await vi.waitFor(() => expect(renderedMaths(byId("question-results"))).toEqual(mathsOf("2x+1", "3x")), { timeout: 5000, interval: 20 });
		const region = text(byId("question-results"));
		expect(region).toContain("20 responses");
		expect(region).toContain("8 (40%)");
		expect(region).toContain("5 (25%)");
		expect(region).toMatch(/Correct/);
		// The two groups beyond the second fold into Other with the answer in no group: 3 + 1 + 1.
		expect(region).toMatch(/Other\s*,?\s*5 \(25%\)/);
		expect(region).toMatch(/Checking:\s*1/);
		expect(region).toMatch(/Could not check:\s*1/);
		expect(region).not.toContain("Results for this question type cannot be shown.");
	});

	test("start from a different question's own maxGroups", async () => {
		mountResults(4);
		await settle();

		expect(inputNamed("Groups to show")?.value).toBe("4");
		await vi.waitFor(() => expect(renderedMaths(byId("question-results"))).toEqual(mathsOf("2x+1", "3x", "x^2", "\\frac{x}{2}")), { timeout: 5000, interval: 20 });
	});

	test("the session page shows them for the STACK question on screen", async () => {
		const question = stackQuestion(1, { prompt: "Write two x plus one.", content: { maxGroups: 3 } });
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

		await vi.waitFor(() => expect(renderedMaths(byId("question-results"))).toEqual(mathsOf("2x+1", "3x", "x^2")), { timeout: 5000, interval: 20 });
		expect(inputNamed("Groups to show")?.value).toBe("3");
		const region = text(byId("question-results"));
		expect(region).toContain("Write two x plus one.");
		expect(region).toContain("8 (40%)");
		expect(region).not.toContain("Results for this question type cannot be shown.");
	});
});
