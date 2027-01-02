import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { descriptorExport, QA_TYPE, sharedExport } from "../support/plugin.js";

/*
 * F18 "Q&A", api-slot slice (criterion 11): what the web app knows of the Q&A
 * slot before its web part loads, in src/descriptor.ts: its type and the
 * label of its "Add a question" entry, importing nothing, so the first load
 * grows only by these. The package exports it as ./descriptor.
 */

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("the Q&A plugin's descriptor", () => {
	it("exports QA_TYPE, the plugin's id", async () => {
		expect(await descriptorExport<string>("QA_TYPE")).toBe(QA_TYPE);
	});

	it("exports qaDescriptor, its type and the label Q&A, and nothing else", async () => {
		expect(await descriptorExport<unknown>("qaDescriptor")).toEqual({ type: QA_TYPE, label: "Q&A" });
	});

	it("gives the shared entry the same QA_TYPE", async () => {
		expect(await sharedExport<string>("QA_TYPE")).toBe(QA_TYPE);
	});

	it("is exported from the package as ./descriptor", () => {
		const manifest = JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8")) as {
			name: string;
			exports: Record<string, unknown>;
		};

		expect(manifest.name).toBe("@engageed/plugin-qa");
		expect(manifest.exports["./descriptor"]).toEqual({ types: "./dist/descriptor.d.ts", default: "./dist/descriptor.js" });
	});
});
