import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { type CheckedPart, type Checker, checkersFor } from "@engageed/plugin-sdk/server";
import { createCheckerFacade } from "@engageed/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serverPlugin } from "../support/plugin.js";

/*
 * F14, slice first-party (F3, F4): the stack plugin's checker part: its
 * configuration name, how its options read the CHECKER_STACK_* variables
 * core hands it, the adapter it makes for checks and for previews, and the
 * check request it builds for the worker's evaluate job.
 *
 * The adapters are observed through the fetch they are given: the global
 * fetch is replaced before the adapter is made, and the first URL called is
 * read from it. Nothing about the adapter itself is mocked.
 */

const LATEX = "(x-1)(x+1)";

afterEach(() => {
	vi.unstubAllGlobals();
});

function checkedPart(): CheckedPart {
	const { checked } = serverPlugin();
	if (checked === undefined) {
		throw new Error("the stack plugin has no checked part yet");
	}
	return checked;
}

/** Makes the adapter for a purpose from a configuration, and gives back what its first call fetched. */
async function firstCallOf(
	config: Record<string, string>,
	purpose: "check" | "preview",
	call: (checker: Checker<unknown>, signal: AbortSignal) => Promise<unknown>,
): Promise<{ url: string; init: RequestInit | undefined }> {
	const fetchSpy = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response("", { status: 503 }));
	vi.stubGlobal("fetch", fetchSpy);
	const part = checkedPart();
	const checker = part.createChecker(part.options.parse(config), purpose);
	await call(checker, new AbortController().signal).catch(() => undefined);
	expect(fetchSpy).toHaveBeenCalled();
	const [url, init] = fetchSpy.mock.calls[0];
	return { url: String(url), init };
}

const settings = { answerTest: "AlgEquiv" };

const check = (checker: Checker<unknown>, signal: AbortSignal) => checker.check({ references: ["x"], response: "x", settings }, signal);
const preview = (checker: Checker<unknown>, signal: AbortSignal) => {
	if (checker.preview === undefined) {
		throw new Error("the adapter has no preview");
	}
	return checker.preview("x", settings, signal);
};

describe("the stack plugin's configuration (F4)", () => {
	it("is configured by CHECKER_STACK_* variables", () => {
		expect(checkedPart().envName).toBe("STACK");
	});

	it("parses an empty configuration, as URL has a default", () => {
		expect(checkedPart().options.safeParse({}).success).toBe(true);
	});

	it("parses URL", () => {
		expect(checkedPart().options.safeParse({ URL: "http://stack.internal:8080" }).success).toBe(true);
	});

	it("ignores a key it does not know, such as TEST_PORT from the compose stack's CHECKER_STACK_TEST_PORT", () => {
		const parsed = checkedPart().options.safeParse({ URL: "http://stack.internal:8080", TEST_PORT: "8091" });

		expect(parsed.success).toBe(true);
		expect(parsed.data).toEqual({ URL: "http://stack.internal:8080" });
	});

	it("makes its adapter through checkersFor when its configuration holds a key it does not know", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		const checkers = checkersFor(registry, { "io.github.m-messer.engageed.stack": { TEST_PORT: "8091" } }, "check");

		expect(Object.keys(checkers)).toEqual(["io.github.m-messer.engageed.stack"]);
	});

	it.each(["not a url", ""])("refuses URL of %j", (value) => {
		expect(checkedPart().options.safeParse({ URL: value }).success).toBe(false);
	});

	it("names only the variable, never the value, when it refuses one", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		const refuse = () => checkersFor(registry, { "io.github.m-messer.engageed.stack": { URL: "secret-value" } }, "check");

		expect(refuse).toThrow("CHECKER_STACK_URL");
		expect(refuse).not.toThrow(/secret-value/);
	});
});

describe("the stack plugin's adapter (F4)", () => {
	it("calls the STACK API at http://localhost:8091 when nothing is configured, to check and to preview", async () => {
		expect((await firstCallOf({}, "check", check)).url.startsWith("http://localhost:8091/")).toBe(true);
		expect((await firstCallOf({}, "preview", preview)).url.startsWith("http://localhost:8091/")).toBe(true);
	});

	it("calls the STACK API at URL, to check and to preview", async () => {
		const config = { URL: "http://stack.internal:8080" };

		expect((await firstCallOf(config, "check", check)).url).toBe("http://stack.internal:8080/grade");
		expect((await firstCallOf(config, "preview", preview)).url).toBe("http://stack.internal:8080/validate");
	});
});

describe("the stack plugin's toCheckRequest (F3)", () => {
	it.each(["AlgEquiv", "EqualComAss", "FacForm", "Expanded"])("checks the answer against the teacher answer alone, under the chosen test (%s)", (answerTest) => {
		const request = checkedPart().toCheckRequest({ teacherAnswer: "(x-1)(x+1)", answerTest, maxGroups: 10 }, { latex: "x^2-1" });

		expect(request).toEqual({ references: ["(x-1)(x+1)"], response: "x^2-1", settings: { answerTest } });
	});
});

describe("the stack plugin with checkersFor (F4)", () => {
	it("makes its adapter for each purpose from an empty configuration, as every default works under the compose stack", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		for (const purpose of ["check", "preview"] as const) {
			const checkers = checkersFor(registry, {}, purpose);

			expect(Object.keys(checkers)).toEqual(["io.github.m-messer.engageed.stack"]);
			expect(typeof checkers["io.github.m-messer.engageed.stack"].check).toBe("function");
		}
	});

	it("can be put behind the checker facade", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		const facade = createCheckerFacade({ checkers: checkersFor(registry, {}, "check"), timeoutMs: 1000 });

		expect(facade.has("io.github.m-messer.engageed.stack")).toBe(true);
	});
});
