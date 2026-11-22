import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { highlightCode } from "@/content/highlighter";
import { blend, contrast } from "../../contrast";

// highlightCode colours a fenced block in one of ADR-005's teaching languages
// with Shiki, and answers null for anything else so the block stays plain.

/** Parses highlighted HTML into a detached element so it can be queried. */
function parse(html: string): HTMLElement {
	const template = document.createElement("template");
	template.innerHTML = html;
	const container = document.createElement("div");
	container.append(template.content.cloneNode(true));
	return container;
}

/** One short program per listed language, under the name an author would type. */
const samples: Array<[string, string]> = [
	["python", "def area(radius):\n    # pi r squared\n    return 3.14 * radius ** 2\n"],
	["javascript", "// add two numbers\nconst add = (a, b) => a + b;\nconsole.log(add(1, \"2\"));\n"],
	["typescript", "interface Point { x: number; y: number }\nconst origin: Point = { x: 0, y: 0 };\n"],
	["java", "public class Main {\n  public static void main(String[] args) {\n    System.out.println(\"Hi\");\n  }\n}\n"],
	["c", "#include <stdio.h>\nint main(void) { printf(\"%d\\n\", 42); return 0; }\n"],
	["cpp", "#include <vector>\nstd::vector<int> values{1, 2, 3};\n"],
	["csharp", "using System;\nclass Program { static void Main() { Console.WriteLine(\"Hi\"); } }\n"],
	["sql", "SELECT name, COUNT(*) FROM students WHERE year = 2 GROUP BY name;\n"],
	["html", "<!-- a heading -->\n<h1 class=\"title\">Hello</h1>\n"],
	["css", "/* the title */\n.title { color: rebeccapurple; margin: 0 auto; }\n"],
	["json", "{ \"name\": \"Ada\", \"age\": 36, \"active\": true, \"tags\": null }\n"],
	["bash", "#!/usr/bin/env bash\nfor file in *.txt; do echo \"$file\"; done\n"],
	["r", "# mean of a vector\nvalues <- c(1, 2, 3)\nprint(mean(values))\n"],
	["matlab", "% a matrix\nA = [1 2; 3 4];\ndisp(inv(A))\n"],
];

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("highlightCode", () => {
	it("returns Shiki's highlighted HTML for a Python block, keeping the text exactly", async () => {
		const code = "def greet(name):\n    return f\"Hello {name}\"\n";
		const html = await highlightCode(code, "python");
		expect(typeof html).toBe("string");
		const container = parse(html as string);
		const pre = container.querySelector("pre.shiki");
		expect(pre, "Shiki's pre.shiki block").not.toBeNull();
		expect(pre?.querySelector("code")).not.toBeNull();
		expect(pre?.textContent?.replace(/\n$/, "")).toBe(code.replace(/\n$/, ""));
		expect(pre?.querySelectorAll("span[style]").length, "coloured tokens").toBeGreaterThan(1);
	});

	it.each(samples)("highlights %s, one of the listed languages", async (language, code) => {
		const html = await highlightCode(code, language);
		expect(html, `${language} is supported`).not.toBeNull();
		expect(parse(html as string).querySelector("pre.shiki")).not.toBeNull();
	});

	it.each(["brainfuck", "cobol", "", "   ", "constructor", "__proto__"])("returns null for the unlisted language %j", async (language) => {
		expect(await highlightCode("++[>+<-]", language)).toBeNull();
	});

	it("escapes the code it highlights", async () => {
		const code = "<script>alert(1)</script>\n<img src=x onerror=alert(1)>";
		const container = parse((await highlightCode(code, "html")) as string);
		expect(container.querySelector("script")).toBeNull();
		expect(container.querySelector("img")).toBeNull();
		expect(container.textContent).toContain("<script>alert(1)</script>");
	});

	it("answers concurrent first calls without failing", async () => {
		const results = await Promise.all([
			highlightCode("x = 1", "python"),
			highlightCode("let x = 1", "javascript"),
			highlightCode("x = 1", "python"),
		]);
		expect(results.every((html) => typeof html === "string")).toBe(true);
		expect(results[0]).toBe(results[2]);
	});

	// The Content-Security-Policy does not allow WebAssembly (no 'wasm-unsafe-eval'),
	// so the highlighter must use Shiki's JavaScript regular-expression engine.
	it("works without WebAssembly", async () => {
		vi.stubGlobal("WebAssembly", undefined);
		vi.resetModules();
		const fresh = await import("@/content/highlighter");
		const html = await fresh.highlightCode("print('no wasm')", "python");
		expect(html).not.toBeNull();
		expect(parse(html as string).querySelector("pre.shiki")).not.toBeNull();
	});

	it("loads Shiki's fine-grained core, not the full bundle or the WebAssembly engine", () => {
		const source = readFileSync(resolve(import.meta.dirname, "../../../src/content/highlighter.ts"), "utf8");
		expect(source, "not the full shiki bundle").not.toMatch(/from\s+["']shiki["']/);
		expect(source, "not shiki's web or full bundles").not.toMatch(/["']shiki\/bundle\//);
		expect(source, "not the Oniguruma WebAssembly engine").not.toMatch(/oniguruma|shiki\/wasm/i);
	});
});

// Criterion 2: highlighted code meets AA contrast in the light and dark themes.
// Shiki's dual-theme output gives each token a light colour (as color or
// --shiki-light) and a dark one (--shiki-dark), and the block a background for
// each. The rendered page is checked again by the dark-theme test in
// e2e/specs/rich-text.spec.ts.
describe("the highlighting themes' contrast", () => {
	/** Reads a CSS custom property or property from an inline style string. */
	function styleValue(style: string, property: string): string | undefined {
		const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, "i").exec(style);
		return match?.[1].trim();
	}

	/** A token colour as #rrggbb, blending any alpha over the background. */
	function solid(colour: string, background: string): string {
		const hex = colour.toLowerCase();
		if (hex.length === 9) {
			return blend(hex.slice(0, 7), background, Number.parseInt(hex.slice(7, 9), 16) / 255);
		}
		return hex;
	}

	it.each(samples)("puts every %s token at 4.5:1 or more on the code background in both themes", async (language, code) => {
		const container = parse((await highlightCode(code, language)) as string);
		const pre = container.querySelector("pre.shiki") as HTMLElement;
		const preStyle = pre.getAttribute("style") ?? "";
		const backgrounds = {
			light: styleValue(preStyle, "--shiki-light-bg") ?? styleValue(preStyle, "background-color"),
			dark: styleValue(preStyle, "--shiki-dark-bg"),
		};
		expect(backgrounds.light, "a light background").toMatch(/^#[0-9a-f]{3,8}$/i);
		expect(backgrounds.dark, "a dark background").toMatch(/^#[0-9a-f]{3,8}$/i);

		const tokens = [...pre.querySelectorAll("span[style]")].filter((span) => span.textContent?.trim());
		expect(tokens.length).toBeGreaterThan(0);
		for (const token of tokens) {
			const tokenStyle = token.getAttribute("style") ?? "";
			const colours = {
				light: styleValue(tokenStyle, "--shiki-light") ?? styleValue(tokenStyle, "color"),
				dark: styleValue(tokenStyle, "--shiki-dark"),
			};
			for (const theme of ["light", "dark"] as const) {
				const background = backgrounds[theme] as string;
				const colour = colours[theme];
				expect(colour, `${theme} colour of ${JSON.stringify(token.textContent)}`).toMatch(/^#[0-9a-f]{3,8}$/i);
				const foreground = solid(colour as string, background);
				expect(contrast(foreground, background), `${theme}: ${JSON.stringify(token.textContent)} ${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
			}
		}
	});
});
