import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mcqStudentView, presenterScreen, screenQuestion, stamp, storedMcq } from "../../../presenterFixtures";
import { mountPresenterScreen, presenterButton, presenterTheme, pressKey, unmountPresenterScreen } from "../../../presenterScreenMount";
import { settle, stubVisualViewport } from "../../../questions";

/*
 * F19 review finding (WCAG 2.1.4): the projector's single-key shortcuts, F,
 * T and Q, can be turned off by a labelled "Keyboard shortcuts" switch beside
 * the other controls. It is on by default and this browser remembers it, as
 * it does the theme. Off, the keys do nothing and the buttons still work,
 * and no button names a shortcut. A key held down toggles once.
 */

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const q1 = storedMcq(1, "What is 2 + 2?");
const openScreen = presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqStudentView(q1) }) });

/** The shortcuts switch, found by its label. */
function shortcutsSwitch(): HTMLInputElement {
	const label = [...document.querySelectorAll("label")].find((candidate) => (candidate.textContent ?? "").trim() === "Keyboard shortcuts");
	expect(label, "a control labelled Keyboard shortcuts").toBeDefined();
	const input = document.getElementById(label!.htmlFor) as HTMLInputElement | null;
	expect(input, "the control the label names").not.toBeNull();
	return input!;
}

async function toggleShortcuts() {
	shortcutsSwitch().click();
	await settle();
}

function corneredQrCodes(): number {
	return [...document.querySelectorAll("img")].filter((image) => (image.getAttribute("alt") ?? "").toLowerCase().includes("qr code")).length;
}

const request = vi.fn(async () => undefined);

beforeEach(() => {
	document.body.innerHTML = "";
	request.mockClear();
	Object.defineProperty(Element.prototype, "requestFullscreen", { value: request, configurable: true, writable: true });
	try {
		localStorage.clear();
	} catch {
		// No storage: nothing to clear.
	}
});

afterEach(() => {
	unmountPresenterScreen();
	delete (Element.prototype as { requestFullscreen?: unknown }).requestFullscreen;
});

describe("the keyboard shortcuts switch", () => {
	test("is a labelled switch, on by default, reachable by keyboard", async () => {
		await mountPresenterScreen({ screen: openScreen });

		const control = shortcutsSwitch();
		expect(control.getAttribute("role") === "switch" || control.type === "checkbox").toBe(true);
		expect(control.checked).toBe(true);
		expect(control.disabled).toBe(false);
		expect(control.tabIndex).toBeGreaterThanOrEqual(0);
	});

	test("off, F, T and Q do nothing, and the buttons still work", async () => {
		await mountPresenterScreen({ screen: openScreen });
		const qrShown = corneredQrCodes();
		await toggleShortcuts();
		expect(shortcutsSwitch().checked).toBe(false);

		await pressKey("f");
		await pressKey("t");
		await pressKey("q");
		expect(request).not.toHaveBeenCalled();
		expect(presenterTheme()).toBe("light");
		expect(corneredQrCodes()).toBe(qrShown);

		presenterButton("full screen").click();
		presenterButton("theme").click();
		await settle();
		expect(request).toHaveBeenCalledTimes(1);
		expect(presenterTheme()).toBe("dark");
	});

	test("on again, the keys work again", async () => {
		await mountPresenterScreen({ screen: openScreen });
		await toggleShortcuts();
		await toggleShortcuts();

		await pressKey("t");
		expect(presenterTheme()).toBe("dark");
	});

	test("is remembered for the next time the projector opens", async () => {
		await mountPresenterScreen({ screen: openScreen });
		await toggleShortcuts();
		unmountPresenterScreen();

		await mountPresenterScreen({ screen: openScreen });
		expect(shortcutsSwitch().checked).toBe(false);
		await pressKey("t");
		expect(presenterTheme()).toBe("light");
	});

	test("works where this browser keeps nothing", async () => {
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("Storage is blocked.");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("Storage is blocked.");
		});
		try {
			await mountPresenterScreen({ screen: openScreen });
			expect(shortcutsSwitch().checked).toBe(true);
			await toggleShortcuts();
			expect(shortcutsSwitch().checked).toBe(false);
		} finally {
			vi.restoreAllMocks();
		}
	});

	test("the buttons name their keys only while shortcuts are on", async () => {
		await mountPresenterScreen({ screen: openScreen });
		const named = () => ["full screen", "theme", "qr code"].map((words) => presenterButton(words).getAttribute("aria-keyshortcuts"));
		expect(named()).toEqual(["F", "T", "Q"]);

		await toggleShortcuts();
		expect(named()).toEqual([null, null, null]);
	});

	test("a key pressed while the switch has focus still works", async () => {
		await mountPresenterScreen({ screen: openScreen });
		const control = shortcutsSwitch();
		control.focus();

		control.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true, cancelable: true }));
		await settle();
		expect(presenterTheme()).toBe("dark");
	});
});

describe("a key held down", () => {
	test("toggles full screen once, not on every repeat", async () => {
		await mountPresenterScreen({ screen: openScreen });

		await pressKey("f");
		await pressKey("f", { repeat: true });
		await pressKey("f", { repeat: true });

		expect(request).toHaveBeenCalledTimes(1);
	});
});
