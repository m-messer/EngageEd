import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * F14, slice move-maths (M1): the maths kit the two maths plugins share (the
 * LaTeX answer schema, the group limit and the grouped summariser and
 * verdict) is the plugin SDK's `./maths` entry, src/maths.ts. It is looked up
 * at run time, by path, so that before it exists each test fails on what it
 * checks instead of the file failing to load.
 */

const here = dirname(fileURLToPath(import.meta.url));

async function mathsKit(): Promise<Record<string, unknown>> {
	const entry = "../../src/maths.js";
	return (await import(/* @vite-ignore */ entry).catch(() => {
		throw new Error("packages/plugin-sdk/src/maths.ts does not exist yet");
	})) as Record<string, unknown>;
}

describe("the plugin SDK's maths entry (M1)", () => {
	it("is exported from the package as ./maths, with types", () => {
		const manifest = JSON.parse(readFileSync(join(here, "../../package.json"), "utf8")) as {
			exports: Record<string, { types?: string; default?: string } | undefined>;
		};

		expect(manifest.exports["./maths"]).toEqual({ types: "./dist/maths.d.ts", default: "./dist/maths.js" });
	});

	it.each(["mathsLatex", "summariseGrouped", "groupedVerdict"])("exports the function %s", async (name) => {
		expect(typeof (await mathsKit())[name]).toBe("function");
	});

	it.each(["mathsLatexSchema", "maxGroupsSchema", "groupedResultSchema", "groupedResultsShape", "groupedFeedbackShape"])(
		"exports the schema or shape %s",
		async (name) => {
			expect((await mathsKit())[name]).toBeTruthy();
		},
	);

	it("keeps the limits: LaTeX up to 500 characters and ten groups by default", async () => {
		const kit = await mathsKit();

		expect(kit.MATHS_LATEX_MAX_LENGTH).toBe(500);
		expect(kit.DEFAULT_MAX_GROUPS).toBe(10);
	});

	it("rejects an empty LaTeX answer and accepts a plain one", async () => {
		const schema = (await mathsKit()).mathsLatexSchema as { safeParse(value: unknown): { success: boolean } };

		expect(schema.safeParse("").success).toBe(false);
		expect(schema.safeParse("x+1").success).toBe(true);
	});
});
