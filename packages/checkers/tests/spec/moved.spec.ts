import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as checkers from "../../src/index.js";

/*
 * F14, slice move-maths (M1): the maths expression and STACK checker adapters
 * live in their plugins (plugins/maths-expression/src/checker.ts and
 * plugins/stack/src/checker.ts), so the checkers package keeps only the
 * contract, the facade, the errors and the fakes. The exports are read at
 * run time so this file compiles whether or not they exist.
 */

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "../../src");

describe("the checkers package without the adapters (M1)", () => {
	it.each(["maths-expression.ts", "stack.ts", "stack-latex.ts"])("has no src/%s", (name) => {
		expect(existsSync(join(sourceRoot, name))).toBe(false);
	});

	it("exports none of the adapters' factories or helpers", () => {
		const names = Object.keys(checkers);

		for (const gone of ["createMathsExpressionChecker", "createStackChecker", "latexToMaxima", "MATHS_EXPRESSION_TRANSPORTS"]) {
			expect(names).not.toContain(gone);
		}
	});

	it("declares neither adapter's settings type", () => {
		const types = readFileSync(join(sourceRoot, "types.ts"), "utf8");

		expect(types).not.toMatch(/\b(MathsExpressionCheckSettings|StackCheckSettings)\b/);
	});

	it("still exports the facade and the errors", () => {
		const names = Object.keys(checkers);

		expect(names).toContain("createCheckerFacade");
		expect(names).toContain("CheckerRejectedError");
		expect(names).toContain("CheckerUnavailableError");
		expect(names).toContain("CheckerTimeoutError");
	});
});
