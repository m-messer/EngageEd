import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

/*
 * F14, slice move-maths (M1): the maths expression and STACK web parts and
 * components live in plugins/maths-expression and plugins/stack, and the
 * app's registry is built from WEB_PLUGINS in @engageed/plugins/web alone.
 */

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../src");

describe("the web app without the maths types' own files (M1)", () => {
	test("has no question-types/maths-expression folder", () => {
		expect(existsSync(join(sourceRoot, "question-types/maths-expression"))).toBe(false);
	});

	test("has no question-types/stack folder", () => {
		expect(existsSync(join(sourceRoot, "question-types/stack"))).toBe(false);
	});

	test("builds its registry from WEB_PLUGINS alone", () => {
		const registry = readFileSync(join(sourceRoot, "question-types/index.ts"), "utf8");

		expect(registry).toMatch(/import\s*\{[^}]*\bWEB_PLUGINS\b[^}]*\}\s*from\s*["']@engageed\/plugins\/web["']/);
		expect(registry).not.toMatch(/from\s*["']\.\/(maths-expression|stack)["']/);
		expect(registry).not.toMatch(/\.\.\.WEB_PLUGINS\s*,/);
	});
});
