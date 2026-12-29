import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SERVER_HOST_MODULES, WEB_HOST_MODULES } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import type { WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import { afterAll, describe, expect, it } from "vitest";
import { buildPlugin } from "../../src/build.js";
import { packArchive, readArchive, verifyArchive, type ArchiveFiles } from "../../src/index.js";
import { KEY_ID, newKeyPair, signIndependently } from "../support/archives.js";
import {
	fileText,
	hostSdk,
	hostServerSdk,
	hostWebSdk,
	importsIn,
	loadDefaultExport,
	removeTemporaryFolders,
	repositoryRoot,
	webModuleNames,
} from "../support/built.js";

/*
 * F15, slice build: the sample plugin in examples/plugins/rating, built once
 * for this file, is an archive the host can use (ADR-016). Its server entry
 * is loaded where only the SDK can be found, and taken through one question.
 */

const RATING_TYPE = "org.example.rating";

let building: Promise<ArchiveFiles> | undefined;

/** The sample's files, built by whichever test asks first, so that a failing build fails each test that needs it. */
function sampleFiles(): Promise<ArchiveFiles> {
	building ??= buildPlugin({ root: join(repositoryRoot, "examples/plugins/rating") });
	return building;
}

async function serverPlugin(): Promise<ServerQuestionPlugin> {
	return loadDefaultExport(await sampleFiles(), "server.mjs", ["@engageed/plugin-sdk"]) as ServerQuestionPlugin;
}

async function webPlugin(): Promise<WebQuestionPlugin> {
	return loadDefaultExport(await sampleFiles(), "web.mjs", ["@engageed/plugin-sdk", "vue", "vuetify"]) as WebQuestionPlugin;
}

/** The value of a registry's lookup, failing the test when there is none. */
function valueOf(lookup: { status: string; value?: unknown }): unknown {
	expect(lookup.status, JSON.stringify(lookup)).toBe("ok");
	return lookup.value;
}

afterAll(() => {
	removeTemporaryFolders();
});

describe("the sample plugin's files", () => {
	it("are its manifest, its two entries, its styles and chunks, and no signature", async () => {
		const names = [...(await sampleFiles()).keys()];

		expect(names).toEqual(expect.arrayContaining(["manifest.json", "server.mjs", "web.mjs", "web.css"]));
		expect(names).not.toContain("SIGNATURE");
		expect(names.filter((name) => name.endsWith(".css"))).toEqual(["web.css"]);
		// At least one chunk for each role, so that a student's page need not fetch the instructor's code.
		expect(names.filter((name) => name.endsWith(".mjs")).length).toBeGreaterThanOrEqual(4);
	});

	it("are ones an archive may hold: signed and packed, they read back and verify", async () => {
		const files = await sampleFiles();
		const { privateKey, publicKey } = newKeyPair();

		const archive = await readArchive(await packArchive(new Map([...files, ["SIGNATURE", signIndependently(files, privateKey)]])));

		expect(() => verifyArchive(archive, [{ keyId: KEY_ID, idPrefix: "org.example", publicKey }])).not.toThrow();
		expect([...archive.files.keys()].sort()).toEqual([...files.keys()].sort());
	});

	it("hold the manifest both entries give", async () => {
		const manifest = JSON.parse(fileText(await sampleFiles(), "manifest.json")) as Record<string, unknown>;

		expect(manifest.id).toBe(RATING_TYPE);
		expect((await serverPlugin()).manifest).toEqual(manifest);
		expect((await webPlugin()).manifest).toEqual(manifest);
	});
});

describe("the sample plugin's imports", () => {
	it("are, on the server, only modules the host gives", async () => {
		const specifiers = importsIn(fileText(await sampleFiles(), "server.mjs")).map(({ specifier }) => specifier);

		expect(specifiers).toContain("@engageed/plugin-sdk");
		expect(specifiers.filter((specifier) => specifier === undefined || !SERVER_HOST_MODULES.includes(specifier))).toEqual([]);
	});

	it("are, in the browser, only modules the host gives and the archive's own chunks", async () => {
		const files = await sampleFiles();
		const specifiers = webModuleNames(files).flatMap((name) => importsIn(fileText(files, name)).map(({ specifier }) => specifier));

		expect(specifiers).toEqual(expect.arrayContaining(["vue", "@engageed/plugin-sdk/web", "vuetify/components/VSlider"]));
		const strangers = specifiers.filter((specifier) => {
			if (specifier === undefined) {
				return true;
			}
			return specifier.startsWith("./") ? !files.has(specifier.slice(2)) : !WEB_HOST_MODULES.includes(specifier);
		});
		expect(strangers).toEqual([]);
	});

	it("load no component with the web entry itself, only on demand", async () => {
		const files = await sampleFiles();
		const reached = new Set(["web.mjs"]);
		const specifiers: string[] = [];
		for (const name of reached) {
			for (const { specifier, dynamic } of importsIn(fileText(files, name))) {
				if (!dynamic && specifier !== undefined) {
					specifiers.push(specifier);
					if (specifier.startsWith("./")) {
						reached.add(specifier.slice(2));
					}
				}
			}
		}

		expect(specifiers.filter((specifier) => specifier.startsWith("vuetify"))).toEqual([]);
		expect(reached.size).toBeLessThan(webModuleNames(files).length);
	});

	// Each mark is text from the package's own code that outlives a build, checked to be there still.
	it.each([
		{ name: "Vue", source: "node_modules/@vue/runtime-core/dist/runtime-core.esm-bundler.js", mark: "__VUE_INSTANCE_SETTERS__" },
		{ name: "Vuetify", source: "node_modules/vuetify/lib/components/VSlider/VSliderThumb.js", mark: "v-slider-thumb__surface" },
		{ name: "the SDK", source: "packages/plugin-sdk/dist/registry-checks.js", mark: "in the list cannot be installed" },
	])("leave the code of $name out of every file", async ({ source, mark }) => {
		expect(readFileSync(join(repositoryRoot, source), "utf8")).toContain(mark);

		const files = await sampleFiles();

		expect([...files.keys()].filter((name) => fileText(files, name).includes(mark))).toEqual([]);
	});
});

describe("the sample plugin's styles", () => {
	it("are its own, without Vuetify's", async () => {
		const css = fileText(await sampleFiles(), "web.css");

		expect(css).toContain("{");
		expect(css).not.toContain(".v-slider__");
	});
});

describe("the sample plugin's built server code, with only the SDK beside it", () => {
	const content = { minimum: 1, maximum: 3, minimumLabel: "Never", maximumLabel: "Always" };

	it("is a plugin the server's registry accepts", async () => {
		const registry = hostServerSdk.createServerRegistry([await serverPlugin()]);

		expect(registry.plugins.map(({ type }) => type)).toEqual([RATING_TYPE]);
		expect(registry.isChecked(RATING_TYPE)).toBe(false);
	});

	it("takes a question from what the instructor sent to one student's feedback", async () => {
		const plugin = await serverPlugin();
		const registry = hostServerSdk.createServerRegistry([plugin]);

		const input = valueOf(registry.parseContentInput(RATING_TYPE, content));
		const stored = plugin.server.toStoredContent(input, undefined);
		const read = valueOf(registry.readContent(RATING_TYPE, plugin.shared.contentVersion, JSON.parse(JSON.stringify(stored))));
		const shown = plugin.shared.schemas.studentContent.parse(plugin.server.toStudentContent(read));
		expect(shown).toEqual(content);

		const answers = [3, 1, 3].map((value) => valueOf(registry.parseAnswer({ type: RATING_TYPE, value })) as { type: string; value: number });
		for (const { value } of answers) {
			expect(() => plugin.server.validateAnswer(read, { value })).not.toThrow();
		}
		const question = { type: RATING_TYPE, content: read };
		const entries = answers.map((answer) => ({ answer, evaluation: null }));

		expect(valueOf(registry.summarise(question, entries, []))).toEqual({
			type: RATING_TYPE,
			responseCount: 3,
			values: [
				{ value: 1, count: 1 },
				{ value: 2, count: 0 },
				{ value: 3, count: 2 },
			],
			mean: 7 / 3,
		});
		expect(valueOf(registry.feedbackFor(question, answers[0], null, []))).toEqual({ type: RATING_TYPE, verdict: "ungraded" });
	});

	it("refuses an answer with the host's own error class, which the API tests for", async () => {
		const plugin = await serverPlugin();

		expect(() => plugin.server.validateAnswer(content, { value: 4 })).toThrow(hostSdk.AnswerError);
	});
});

describe("the sample plugin's built web code", () => {
	it("is a plugin the web registry accepts, whose schemas work without the host's zod", async () => {
		const plugin = await webPlugin();
		const registry = hostWebSdk.createWebRegistry([plugin]);

		expect(registry.plugins.map(({ type }) => type)).toEqual([RATING_TYPE]);
		expect(registry.parseContentInput(RATING_TYPE, plugin.web.toContent(plugin.web.emptyDraft())).status).toBe("ok");
		expect(registry.parseAnswer({ type: RATING_TYPE, value: "three" }).status).toBe("invalid");
	});
});
