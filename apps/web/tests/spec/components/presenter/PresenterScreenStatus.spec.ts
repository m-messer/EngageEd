import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mcqStudentView, presenterScreen, screenQuestion, stamp, storedMcq } from "../../../presenterFixtures";
import { liveRegionText, mountPresenterScreen, presenterPageText, unmountPresenterScreen, updatePresenterScreen } from "../../../presenterScreenMount";
import { stubVisualViewport } from "../../../questions";

/*
 * F19 review findings on what the projector announces (WCAG 4.1.3): the
 * reconnecting line is a status region kept on the page whose text changes;
 * the polite region says when the session ends and when answers close, as
 * well as which question is on screen; and a notice the page gives, such as
 * live updates having stopped, shows beside the reconnecting line.
 */

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const q1 = storedMcq(1, "What is 2 + 2?");
const openScreen = presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqStudentView(q1) }) });

/** The status region that holds `text`, failing when none does. */
function statusRegionHolding(text: string): Element {
	const found = [...document.querySelectorAll("[role=\"status\"], [role=\"alert\"]")].find((region) => (region.textContent ?? "").includes(text));
	expect(found, `a status region holding "${text}"`).toBeDefined();
	return found!;
}

beforeEach(() => {
	document.body.innerHTML = "";
});

afterEach(() => {
	unmountPresenterScreen();
});

describe("reconnecting", () => {
	test("is said in a status region that stays on the page while connected", async () => {
		await mountPresenterScreen({ screen: openScreen, reconnecting: true });
		const region = statusRegionHolding("Reconnecting…");

		await updatePresenterScreen({ reconnecting: false });
		expect(region.isConnected, "the region stays on the page").toBe(true);
		expect(region.textContent ?? "").not.toContain("Reconnecting");

		await updatePresenterScreen({ reconnecting: true });
		expect(region.textContent ?? "").toContain("Reconnecting…");
	});
});

describe("the polite region", () => {
	test("says when answers close", async () => {
		await mountPresenterScreen({ screen: openScreen });
		expect(liveRegionText()).not.toContain("Answers are now closed");

		await updatePresenterScreen({ screen: { ...openScreen, updatedAt: stamp(2), question: { ...openScreen.question!, phase: "closed" } } });
		expect(liveRegionText()).toContain("Answers are now closed");
	});

	test("says when the session ends", async () => {
		await mountPresenterScreen({ screen: openScreen });
		expect(liveRegionText()).not.toContain("The session has now ended");

		await updatePresenterScreen({ screen: { ...openScreen, status: "ended", updatedAt: stamp(3), question: null } });
		expect(liveRegionText()).toContain("The session has now ended");
	});

	test("words its announcements apart from the text on screen, so a search for that text finds it once", async () => {
		await mountPresenterScreen({ screen: openScreen });
		await updatePresenterScreen({ screen: { ...openScreen, updatedAt: stamp(2), question: { ...openScreen.question!, phase: "closed" } } });
		expect(liveRegionText()).not.toContain("Answers closed");

		await updatePresenterScreen({ screen: { ...openScreen, status: "ended", updatedAt: stamp(3), question: null } });
		expect(liveRegionText()).not.toContain("This session has ended");
	});
});

describe("a notice from the page", () => {
	test("shows in a status region beside the reconnecting line, before the question", async () => {
		await mountPresenterScreen({ screen: openScreen, notice: "Live updates stopped because you were signed out." });

		const region = statusRegionHolding("Live updates stopped because you were signed out.");
		const heading = document.querySelector("h1")!;
		expect(region.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING, "before the question's heading").toBeTruthy();
	});

	test("shows nothing when there is none", async () => {
		await mountPresenterScreen({ screen: openScreen });

		expect(presenterPageText()).not.toContain("Live updates");
	});
});
