import { HOST_KIT } from "@engageed/plugin-sdk/web";
import { mount } from "@vue/test-utils";
import axios from "axios";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { createApp, h, inject } from "vue";
import { z } from "zod";
import { hostKit, registerPlugins } from "../../../src/plugins";
import type { MockedAxios } from "../../questionFixtures";
import { mathsOf, renderedMaths } from "../../renderedMaths";

// B6 (ADR-015): the app provides the host kit under HOST_KIT, and a
// question type's components reach the app's RichText, RichTextPreview,
// MathsLatex, MathInput, MathsAnswer, MathsAnswerFeedback, GroupedResults,
// zodRule and previewAnswer only through it: nothing in a type's folder
// imports the app's code. The router and Vuetify are replaced by plugins
// that do nothing, so registering the app's plugins here installs only what
// this spec is about.

vi.mock("../../../src/router", () => ({ default: { install: () => undefined } }));
vi.mock("../../../src/plugins/vuetify", () => ({ default: { install: () => undefined } }));
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const mockedAxios = axios as unknown as MockedAxios;

const KIT_COMPONENTS = ["RichText", "RichTextPreview", "MathsLatex", "MathInput", "MathsAnswer", "MathsAnswerFeedback", "GroupedResults"] as const;

/** The kit as a component of an app with the app's plugins registered injects it. */
function kitInApp() {
	const app = createApp({ render: () => null });
	registerPlugins(app);
	return app.runWithContext(() => inject(HOST_KIT));
}

describe("the host kit", () => {
	test("is provided to the whole app when its plugins are registered", () => {
		const kit = kitInApp();

		expect(kit, "registerPlugins provides HOST_KIT").toBeDefined();
		expect(kit).toBe(hostKit);
	});

	test("holds every component a type may use, and zodRule and previewAnswer", () => {
		const kit = kitInApp();

		for (const name of KIT_COMPONENTS) {
			expect(kit?.components[name], `the kit's ${name}`).toBeTruthy();
		}
		expect(typeof kit?.zodRule).toBe("function");
		expect(typeof kit?.previewAnswer).toBe("function");
	});

	test("its RichText renders Markdown and its MathsLatex renders maths, as the app's own do", async () => {
		const kit = kitInApp()!;

		const markdown = mount({ render: () => h(kit.components.RichText, { source: "Six sevens make **forty-two**." }) }, { attachTo: document.body });
		await vi.waitFor(() => expect(markdown.find("strong").text()).toBe("forty-two"), { timeout: 5000 });
		markdown.unmount();

		const maths = mount({ render: () => h(kit.components.MathsLatex, { latex: "2x+1" }) }, { attachTo: document.body });
		await vi.waitFor(() => expect(renderedMaths()).toEqual(mathsOf("2x+1")), { timeout: 5000, interval: 20 });
		maths.unmount();
		document.body.innerHTML = "";
	});

	test("its zodRule turns a schema into a field rule with the schema's message", () => {
		const rule = kitInApp()!.zodRule(z.string().trim().min(1, "You must enter the model answer."));

		expect(rule("42")).toBe(true);
		expect(rule("  ")).toBe("You must enter the model answer.");
		expect(rule(undefined)).toBe("You must enter the model answer.");
	});

	test("its previewAnswer asks the API how the question's checker reads the answer (ADR-014)", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { status: "read", latex: "2x" } });
		const questionId = "00000000-0000-4000-8000-000000000001";

		await expect(kitInApp()!.previewAnswer({ questionId, latex: "x+x" })).resolves.toEqual({ status: "read", latex: "2x" });
		expect(mockedAxios.post).toHaveBeenCalledWith("/api/participants/me/preview", { questionId, latex: "x+x" }, expect.anything());
	});
});

describe("a question type's own files", () => {
	const typesFolder = resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/question-types");

	/** Every file below a folder. */
	function filesIn(folder: string): string[] {
		return readdirSync(folder).flatMap((name) => {
			const path = join(folder, name);
			return statSync(path).isDirectory() ? filesIn(path) : [path];
		});
	}

	/** The modules a source file imports, statically or dynamically. */
	function importsOf(path: string): string[] {
		const source = readFileSync(path, "utf8");
		return [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)].map((match) => match[1]);
	}

	const typeFolders = readdirSync(typesFolder).filter((name) => statSync(join(typesFolder, name)).isDirectory());

	test("there is a folder for each installed type", () => {
		expect(typeFolders.sort()).toEqual(["maths-expression", "mcq", "stack"]);
	});

	test.each(typeFolders)("%s imports nothing of the app's: what it needs comes from the host kit", (folder) => {
		const root = join(typesFolder, folder);
		const offending: string[] = [];
		for (const file of filesIn(root)) {
			for (const specifier of importsOf(file)) {
				const isApp = specifier.startsWith("@/");
				const fromRoot = relative(root, resolve(dirname(file), specifier));
				const leavesFolder = specifier.startsWith(".") && (fromRoot === ".." || fromRoot.startsWith(`..${sep}`));
				if (isApp || leavesFolder) {
					offending.push(`${relative(typesFolder, file)} imports ${specifier}`);
				}
			}
		}
		expect(offending).toEqual([]);
	});
});
