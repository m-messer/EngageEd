import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { type CheckedPart, type Checker, checkersFor } from "@engageed/plugin-sdk/server";
import { createCheckerFacade } from "@engageed/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serverPlugin } from "../support/plugin.js";

/*
 * F14, slice first-party (F3, F4): the mathsExpression plugin's checker part: its
 * configuration name, how its options read the CHECKER_MATHS_EXPRESSION_* variables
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
		throw new Error("the mathsExpression plugin has no checked part yet");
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

const EMULATOR_PATH = "/2015-03-31/functions/function/invocations";

const check = (checker: Checker<unknown>, signal: AbortSignal) => checker.equivalent("x", "y", {}, signal);
const preview = (checker: Checker<unknown>, signal: AbortSignal) => {
	if (checker.preview === undefined) {
		throw new Error("the adapter has no preview");
	}
	return checker.preview("x", {}, signal);
};

describe("the mathsExpression plugin's configuration (F4)", () => {
	it("is configured by CHECKER_MATHS_EXPRESSION_* variables", () => {
		expect(checkedPart().envName).toBe("MATHS_EXPRESSION");
	});

	it("parses an empty configuration, as every key has a default", () => {
		expect(checkedPart().options.safeParse({}).success).toBe(true);
	});

	it("parses URL, TRANSPORT, PREVIEW_URL and PREVIEW_TRANSPORT", () => {
		const parsed = checkedPart().options.safeParse({
			URL: "http://checker.internal:9000",
			TRANSPORT: "http",
			PREVIEW_URL: "http://preview.internal:9001",
			PREVIEW_TRANSPORT: "lambda-emulator",
		});

		expect(parsed.success).toBe(true);
	});

	it("ignores a key it does not know, as core hands it every CHECKER_MATHS_EXPRESSION_* variable", () => {
		const parsed = checkedPart().options.safeParse({ URL: "http://checker.internal:9000", TEST_PORT: "8090" });

		expect(parsed.success).toBe(true);
		expect(parsed.data).not.toHaveProperty("TEST_PORT");
	});

	it("makes its adapter through checkersFor when its configuration holds a key it does not know", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		const checkers = checkersFor(registry, { "io.github.m-messer.engageed.maths-expression": { TEST_PORT: "8090" } }, "check");

		expect(Object.keys(checkers)).toEqual(["io.github.m-messer.engageed.maths-expression"]);
	});

	it.each([
		["URL", "not a url"],
		["URL", ""],
		["TRANSPORT", "grpc"],
		["PREVIEW_URL", "not a url"],
		["PREVIEW_TRANSPORT", "grpc"],
	])("refuses %s of %j", (key, value) => {
		expect(checkedPart().options.safeParse({ [key]: value }).success).toBe(false);
	});

	it("names only the variable, never the value, when it refuses one", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		const refuse = () => checkersFor(registry, { "io.github.m-messer.engageed.maths-expression": { TRANSPORT: "secret-value" } }, "check");

		expect(refuse).toThrow("CHECKER_MATHS_EXPRESSION_TRANSPORT");
		expect(refuse).not.toThrow(/secret-value/);
	});
});

describe("the mathsExpression plugin's adapter (F4)", () => {
	it("checks at http://localhost:8090 through the Lambda emulator when nothing is configured", async () => {
		const { url } = await firstCallOf({}, "check", check);

		expect(url).toBe(`http://localhost:8090${EMULATOR_PATH}`);
	});

	it("previews at http://localhost:8092 through the Lambda emulator when nothing is configured", async () => {
		const { url } = await firstCallOf({}, "preview", preview);

		expect(url).toBe(`http://localhost:8092${EMULATOR_PATH}`);
	});

	it("checks at URL, and previews at the default preview URL while PREVIEW_URL is not set", async () => {
		const config = { URL: "http://checker.internal:9000" };

		expect((await firstCallOf(config, "check", check)).url).toBe(`http://checker.internal:9000${EMULATOR_PATH}`);
		expect((await firstCallOf(config, "preview", preview)).url).toBe(`http://localhost:8092${EMULATOR_PATH}`);
	});

	it("previews at PREVIEW_URL, and checks at the default URL while URL is not set", async () => {
		const config = { PREVIEW_URL: "http://preview.internal:9001" };

		expect((await firstCallOf(config, "preview", preview)).url).toBe(`http://preview.internal:9001${EMULATOR_PATH}`);
		expect((await firstCallOf(config, "check", check)).url).toBe(`http://localhost:8090${EMULATOR_PATH}`);
	});

	it("uses TRANSPORT for checks and PREVIEW_TRANSPORT for previews, each on its own", async () => {
		const config = {
			URL: "http://checker.internal:9000",
			TRANSPORT: "http",
			PREVIEW_URL: "http://preview.internal:9001",
			PREVIEW_TRANSPORT: "lambda-emulator",
		};

		expect((await firstCallOf(config, "check", check)).url).toBe("http://checker.internal:9000/evaluate");
		expect((await firstCallOf(config, "preview", preview)).url).toBe(`http://preview.internal:9001${EMULATOR_PATH}`);
	});

	it("previews over plain HTTP when PREVIEW_TRANSPORT is http", async () => {
		const config = { PREVIEW_URL: "http://preview.internal:9001", PREVIEW_TRANSPORT: "http", TRANSPORT: "lambda-emulator" };

		expect((await firstCallOf(config, "preview", preview)).url).toBe("http://preview.internal:9001/evaluate");
		expect((await firstCallOf(config, "check", check)).url).toBe(`http://localhost:8090${EMULATOR_PATH}`);
	});
});

describe("the mathsExpression plugin's toCheckRequest (F3)", () => {
	const content = { acceptedAnswers: ["(x-1)(x+1)", "x^2-1"], maxGroups: 10 };

	it("checks the answer against every accepted answer, in order, with no settings", () => {
		const request = checkedPart().toCheckRequest(content, { latex: "x^2-1" });

		expect(request).toEqual({ references: ["(x-1)(x+1)", "x^2-1"], response: "x^2-1", settings: {} });
	});

	it("builds a request that does not share the stored content's array", () => {
		const request = checkedPart().toCheckRequest(content, { latex: "x" });

		expect(request.references).not.toBe(content.acceptedAnswers);
	});
});

describe("the mathsExpression plugin with checkersFor (F4)", () => {
	it("makes its adapter for each purpose from an empty configuration, as every default works under the compose stack", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		for (const purpose of ["check", "preview"] as const) {
			const checkers = checkersFor(registry, {}, purpose);

			expect(Object.keys(checkers)).toEqual(["io.github.m-messer.engageed.maths-expression"]);
			expect(typeof checkers["io.github.m-messer.engageed.maths-expression"].check).toBe("function");
		}
	});

	it("can be put behind the checker facade", () => {
		const registry = createQuestionRegistry([serverPlugin()]);

		const facade = createCheckerFacade({ checkers: checkersFor(registry, {}, "check"), timeoutMs: 1000 });

		expect(facade.has("io.github.m-messer.engageed.maths-expression")).toBe(true);
	});
});
