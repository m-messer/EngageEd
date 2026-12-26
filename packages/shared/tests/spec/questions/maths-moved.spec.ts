import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as shared from "../../../src/index.js";

/*
 * F14, slice move-maths (M1): the maths expression and STACK schemas,
 * summarisers and feedbackers live in their plugins, and the maths kit they
 * share (grouped.ts) lives in @engageed/plugin-sdk, so the shared package has
 * no file for any of them and exports no name for them. The unions keep
 * private, unexported copies until they retire. The exports are read at run
 * time so this file compiles whether or not they exist.
 */

const here = dirname(fileURLToPath(import.meta.url));

const GROUPED_NAMES = [
	"MATHS_LATEX_MAX_LENGTH",
	"DEFAULT_MAX_GROUPS",
	"mathsLatex",
	"mathsLatexSchema",
	"maxGroupsSchema",
	"groupedResultSchema",
	"groupedResultsShape",
	"groupedFeedbackShape",
	"summariseGrouped",
	"groupedVerdict",
];

describe("the shared package without the maths types (M1)", () => {
	it.each(["maths-expression.ts", "stack.ts", "grouped.ts"])("has no exported module src/questions/%s", (name) => {
		expect(existsSync(join(here, "../../../src/questions", name))).toBe(false);
	});

	it("exports no maths expression or STACK name", () => {
		const names = Object.keys(shared).filter(
			(name) => /^(mathsExpression|stack|MATHS_EXPRESSION_|STACK_)/.test(name) || /(MathsExpression|Stack)(?![a-z])/.test(name),
		);

		expect(names).toEqual([]);
	});

	it("exports none of the maths kit's names, which moved to the plugin SDK", () => {
		const names = Object.keys(shared);

		expect(GROUPED_NAMES.filter((name) => names.includes(name))).toEqual([]);
	});
});
