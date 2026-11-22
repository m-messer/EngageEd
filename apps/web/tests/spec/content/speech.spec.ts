import katex from "katex";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { speakMathml } from "@/content/speech";

// speakMathml turns the MathML KaTeX renders into spoken English with Speech
// Rule Engine, so RichText can name the maths for screen readers (ADR-005).
// This spec runs in jsdom, on the engine's browser path; speechWording.spec.ts
// checks its exact words.

/** The <math> element KaTeX renders for a TeX expression, as RichText finds it in the page. */
function mathmlFor(expression: string): string {
	const template = document.createElement("template");
	template.innerHTML = katex.renderToString(expression, { output: "mathml" });
	return template.content.querySelector("math")?.outerHTML ?? "";
}

const requests: string[] = [];

// The engine loads with the first test, so these watch every request it could make.
beforeAll(() => {
	vi.stubGlobal("fetch", vi.fn((url: unknown) => {
		requests.push(String(url));
		return Promise.reject(new Error("no network in this test"));
	}));
	vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation((_method: string, url: string | URL) => {
		requests.push(String(url));
	});
});

afterAll(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("speakMathml", () => {
	it("speaks a simple fraction as words", async () => {
		const speech = await speakMathml(mathmlFor("\\frac12"));

		expect(speech?.toLowerCase()).toContain("half");
	});

	it("loads its rule files from the bundle, never over the network", async () => {
		await speakMathml(mathmlFor("x + 1"));

		expect(requests).toEqual([]);
	});

	it.each([
		["unclosed markup", "<math><mi>x</mi>"],
		["text that is not markup", "not maths"],
		["an empty string", ""],
		["markup that is not MathML", "<div>x</div>"],
	])("returns null for %s instead of speaking the parser's complaint", async (_description, mathml) => {
		expect(await speakMathml(mathml)).toBeNull();
	});
});
