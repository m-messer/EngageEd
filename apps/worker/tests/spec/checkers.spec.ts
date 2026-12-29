import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CheckerTimeoutError } from "@engageed/checkers";
import { PluginRegistryError } from "@engageed/plugin-sdk";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { SHORT_CHECKED_TYPE, shortCheckedPlugin } from "@engageed/plugin-sdk/testing";
import { PLUGINS } from "@engageed/plugins";
import { createWorkerCheckerFacade } from "../../src/checkers";
import { loadConfig } from "../../src/config";

/**
 * The worker's checker facade, built from its configuration (ADR-012): the
 * maths expression adapter at CHECKER_MATHS_EXPRESSION_URL, through the
 * emulator unless CHECKER_MATHS_EXPRESSION_TRANSPORT is "http", and the
 * STACK adapter at CHECKER_STACK_URL, under CHECKER_TIMEOUT_MS. Stand-ins for
 * compareExpressions and the STACK API record the paths they are called on;
 * the compareExpressions one answers as the emulator does, or as plain HTTP
 * when started so.
 */

type Reply = (muEd: { preSubmissionFeedback?: { enabled?: boolean } }) => unknown | "hang";

let server: Server | undefined;

afterEach(async () => {
	if (server !== undefined) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server?.close(() => resolve()));
		server = undefined;
	}
});

async function startBackend(reply: Reply, plainHttp = false): Promise<{ url: string; paths: string[] }> {
	const paths: string[] = [];
	server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			paths.push(request.url ?? "");
			const text = Buffer.concat(chunks).toString("utf8");
			const muEd = plainHttp ? JSON.parse(text) : JSON.parse((JSON.parse(text) as { body: string }).body);
			const answer = reply(muEd);
			if (answer === "hang") {
				return;
			}
			response.writeHead(200, { "Content-Type": "application/json" });
			if (plainHttp) {
				response.end(JSON.stringify(answer));
			} else {
				response.end(JSON.stringify({ statusCode: 200, headers: {}, body: JSON.stringify(answer) }));
			}
		});
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}`, paths };
}

/** A stand-in for the STACK API that passes every answer. */
async function startStackApi(): Promise<{ url: string; paths: string[] }> {
	const paths: string[] = [];
	server = createServer((request: IncomingMessage, response: ServerResponse) => {
		request.resume();
		request.on("end", () => {
			paths.push(request.url ?? "");
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ isgradable: true, score: 1, prtresults: { prt1: { score: 1, errors: [] } } }));
		});
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}`, paths };
}

function compareExpressions(muEd: { preSubmissionFeedback?: { enabled?: boolean } }): unknown {
	if (muEd.preSubmissionFeedback?.enabled === true) {
		return [{ preSubmissionFeedback: { latex: "2x", sympy: "2*x" } }];
	}
	return [{ awardedPoints: 1, responseLatex: "x+x" }];
}

describe("createWorkerCheckerFacade", () => {
	it("has the maths expression and STACK checkers", () => {
		const facade = createWorkerCheckerFacade(loadConfig({}));

		expect(facade.has("io.github.m-messer.engageed.maths-expression")).toBe(true);
		expect(facade.has("io.github.m-messer.engageed.stack")).toBe(true);
	});

	it("checks STACK answers with the API at CHECKER_STACK_URL", async () => {
		const backend = await startStackApi();
		const facade = createWorkerCheckerFacade(loadConfig({ CHECKER_STACK_URL: backend.url }));

		const result = await facade.check("io.github.m-messer.engageed.stack", {
			references: ["2x"],
			response: "x+x",
			settings: { answerTest: "AlgEquiv" },
		});

		expect(result.correct).toBe(true);
		expect(backend.paths).toEqual(["/grade"]);
	});

	it("checks maths expressions with the container at CHECKER_MATHS_EXPRESSION_URL", async () => {
		const backend = await startBackend(compareExpressions);
		const facade = createWorkerCheckerFacade(loadConfig({ CHECKER_MATHS_EXPRESSION_URL: backend.url }));

		const result = await facade.check("io.github.m-messer.engageed.maths-expression", { references: ["2x"], response: "x+x", settings: {} });

		expect(result.correct).toBe(true);
		expect(backend.paths.length).toBeGreaterThan(0);
		expect(backend.paths.every((path) => path === "/2015-03-31/functions/function/invocations")).toBe(true);
	});

	it("posts straight to /evaluate when CHECKER_MATHS_EXPRESSION_TRANSPORT is http", async () => {
		const backend = await startBackend(compareExpressions, true);
		const facade = createWorkerCheckerFacade(
			loadConfig({ CHECKER_MATHS_EXPRESSION_URL: backend.url, CHECKER_MATHS_EXPRESSION_TRANSPORT: "http" }),
		);

		const result = await facade.check("io.github.m-messer.engageed.maths-expression", { references: ["2x"], response: "x+x", settings: {} });

		expect(result.correct).toBe(true);
		expect(backend.paths.length).toBeGreaterThan(0);
		expect(backend.paths.every((path) => path === "/evaluate")).toBe(true);
	});

	it("gives each call CHECKER_TIMEOUT_MS", async () => {
		const backend = await startBackend(() => "hang");
		const facade = createWorkerCheckerFacade(
			loadConfig({ CHECKER_MATHS_EXPRESSION_URL: backend.url, CHECKER_TIMEOUT_MS: "50" }),
		);

		await expect(facade.equivalent("io.github.m-messer.engageed.maths-expression", "x+x", "2x", {})).rejects.toBeInstanceOf(CheckerTimeoutError);
	});
});

// F15, slice servers (ADR-016): a plugin installed while the app runs is not
// one of those the configuration was read for, so its facade is made from the
// variables that were set at boot.
describe("the checker settings of a plugin installed later", () => {
	const registry = createServerRegistry([...PLUGINS, shortCheckedPlugin]);

	it("are its own CHECKER_* variables", () => {
		const facadeWith = (url: string) => createWorkerCheckerFacade(loadConfig({ CHECKER_SHORT_URL: url }), undefined, registry);

		expect(facadeWith("http://checker-short:9000").has(SHORT_CHECKED_TYPE)).toBe(true);
		expect(() => facadeWith("nonsense")).toThrow(PluginRegistryError);
		expect(() => facadeWith("nonsense")).toThrow("CHECKER_SHORT_URL");
		expect(() => facadeWith("nonsense")).not.toThrow("nonsense");
	});

	it("are its defaults when none is set, and never another plugin's", () => {
		const config = loadConfig({ CHECKER_SHORTER_URL: "nonsense" });

		expect(createWorkerCheckerFacade(config, undefined, registry).has(SHORT_CHECKED_TYPE)).toBe(true);
	});
});
