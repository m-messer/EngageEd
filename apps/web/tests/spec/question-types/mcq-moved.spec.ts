import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

/*
 * F14, slice move-mcq (M1): the multiple-choice web part and components live
 * in plugins/mcq, and the app's registry is built from WEB_PLUGINS in
 * @engageed/plugins/web.
 */

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../src");

describe("the web app without multiple choice's own files (M1)", () => {
	test("has no question-types/mcq folder", () => {
		expect(existsSync(join(sourceRoot, "question-types/mcq"))).toBe(false);
	});

	test("builds its registry from WEB_PLUGINS in @engageed/plugins/web", () => {
		const registry = readFileSync(join(sourceRoot, "question-types/index.ts"), "utf8");

		expect(registry).toMatch(/import\s*\{[^}]*\bWEB_PLUGINS\b[^}]*\}\s*from\s*["']@engageed\/plugins\/web["']/);
		expect(registry).not.toMatch(/from\s*["']\.\/mcq["']/);
	});
});
