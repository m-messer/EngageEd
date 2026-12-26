import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as shared from "../../../src/index.js";

/*
 * F14, slice move-mcq (M1, M2): multiple choice's schemas, summariser and
 * feedbacker live in plugins/mcq, so the shared package has no file for it
 * and exports no name for it. The exports are read at run time so this file
 * compiles whether or not they exist. The specs for the moved code move
 * with it.
 */

const here = dirname(fileURLToPath(import.meta.url));

describe("the shared package without multiple choice (M1)", () => {
	it("has no src/questions/mcq.ts", () => {
		expect(existsSync(join(here, "../../../src/questions/mcq.ts"))).toBe(false);
	});

	it("exports no mcq, Mcq or MCQ name", () => {
		const names = Object.keys(shared).filter((name) => /^(mcq|Mcq|MCQ_)/.test(name) || /(Mcq|Mcqs)(?![a-z])/.test(name));

		expect(names).toEqual([]);
	});
});
