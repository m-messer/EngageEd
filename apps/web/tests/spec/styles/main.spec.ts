import { resolve } from "node:path";
import { compile } from "sass-embedded";
import { describe, expect, it } from "vitest";
import vuetify from "@/plugins/vuetify";
import { contrast } from "../../contrast";

// The global stylesheet, compiled and read back as CSS rules.

const stylesheetPath = resolve(import.meta.dirname, "../../../src/styles/main.scss");

function rule(selector: string): CSSStyleRule | undefined {
	const style = document.createElement("style");
	style.textContent = compile(stylesheetPath).css;
	document.head.append(style);
	const rules = [...(style.sheet?.cssRules ?? [])];
	style.remove();
	return rules.find((candidate): candidate is CSSStyleRule => candidate instanceof CSSStyleRule && candidate.selectorText === selector);
}

// KaTeX writes its own red (#cc0000) inline on invalid TeX, which is about
// 3.2:1 on the dark theme's background, and marks the error by colour alone.
describe("invalid maths in question text", () => {
	it("takes the theme's error colour over KaTeX's inline red", () => {
		const error = rule(".rich-text .katex-error");

		expect(error?.style.getPropertyValue("color")).toBe("rgb(var(--v-theme-error))");
		expect(error?.style.getPropertyPriority("color")).toBe("important");
	});

	it("is underlined, so colour is not the only mark", () => {
		const error = rule(".rich-text .katex-error");

		expect(error?.style.getPropertyValue("text-decoration-line")).toBe("underline");
		expect(error?.style.getPropertyValue("text-decoration-style")).toBe("wavy");
	});

	it.each(["light", "dark"])("is 4.5:1 or more on the %s theme's background and surface", (themeName) => {
		const { error, background, surface } = vuetify.theme.computedThemes.value[themeName].colors;
		for (const behind of [background, surface]) {
			expect(contrast(error, behind), `${error} on ${behind}`).toBeGreaterThanOrEqual(4.5);
		}
	});
});

// KaTeX places its visually hidden MathML absolutely. A scroll box that is not
// positioned does not contain it, so a long formula still widened the page.
describe("the scroll box for display maths and read-backs", () => {
	it("is positioned, so absolutely placed KaTeX output stays inside its scrolling", () => {
		const box = rule(".rich-text-scroll");

		expect(box?.style.getPropertyValue("position")).toBe("relative");
		expect(box?.style.getPropertyValue("overflow-x")).toBe("auto");
	});
});

// MathLive lays a long answer out wider than its box, and with overflow left
// visible that widened a 360px page (WCAG 1.4.10), as the parse preview e2e
// showed with a long nested fraction.
describe("the maths input", () => {
	it("scrolls sideways in its own box rather than widening the page", () => {
		const field = rule("math-field.maths-input");

		expect(field?.style.getPropertyValue("overflow-x")).toBe("auto");
		expect(field?.style.getPropertyValue("max-width")).toBe("100%");
	});
});
