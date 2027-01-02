import { afterEach, beforeEach, expect, test } from "vitest";
import { mcqFullView, presenterScreen, screenQuestion, stamp, storedMcq } from "../../../presenterFixtures";
import { mountPresenterScreen, presenterPageText, unmountPresenterScreen } from "../../../presenterScreenMount";
import { stubVisualViewport } from "../../../questions";

/*
 * F19 review finding: with results shown but none counted yet, and the
 * answer not revealed, the projector says results are on their way rather
 * than showing an empty area under the prompt.
 */

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const RESULTS_PENDING = "Results will appear here as answers are counted.";
const q1 = storedMcq(1, "What is 2 + 2?");

beforeEach(() => {
	document.body.innerHTML = "";
});

afterEach(() => {
	unmountPresenterScreen();
});

test("results shown before any are counted: says they will appear", async () => {
	await mountPresenterScreen({ screen: presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqFullView(q1, false), resultsShown: true, results: null }) }) });

	expect(presenterPageText()).toContain(RESULTS_PENDING);
});

test("revealed with results hidden: says nothing of them", async () => {
	await mountPresenterScreen({ screen: presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqFullView(q1, true), phase: "closed", answerRevealed: true, results: null }) }) });

	expect(presenterPageText()).not.toContain(RESULTS_PENDING);
});
