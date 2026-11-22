// @vitest-environment node
import "speech-rule-engine/lib/require.mjs";
import { DOMParser } from "@xmldom/xmldom";
import katex from "katex";
import { beforeAll, describe, expect, it, vi } from "vitest";

// What speakMathml says. jsdom's XPath misses some of the conditions Speech
// Rule Engine's rules test, so it says "x raised to the 2 power" where a
// browser says "x squared". This spec runs in Node instead, where the engine
// uses its own XML parser and XPath (loaded by its require shim above) and
// speaks as a browser does.

/** The <math> element KaTeX renders for a TeX expression. */
function mathmlFor(expression: string): string {
	return katex.renderToString(expression, { output: "mathml" }).match(/<math[\s\S]*<\/math>/)?.[0] ?? "";
}

let speakMathml: typeof import("@/content/speech").speakMathml;

beforeAll(async () => {
	vi.stubGlobal("DOMParser", DOMParser);
	({ speakMathml } = await import("@/content/speech"));
});

describe("speakMathml's wording", () => {
	it.each([
		["\\frac12", "one half"],
		["x^2", "x squared"],
		["\\sqrt{2}", "the square root of 2"],
		["x = \\pm 2", "x equals plus or minus 2"],
	])("speaks %s as %j, in ClearSpeak's style", async (expression, speech) => {
		expect(await speakMathml(mathmlFor(expression))).toBe(speech);
	});
});
