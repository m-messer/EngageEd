import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type CheckerFacade, CheckerTimeoutError } from "@engageed/checkers";
import { type Config, loadConfig } from "../../src/config";

// F12 "maths input", slice 6 (maths-expression-api): the API's checker
// facade, built from its configuration as the worker builds its own
// (ADR-012): the maths expression adapter at CHECKER_MATHS_EXPRESSION_URL,
// under CHECKER_TIMEOUT_MS. The API calls it only when an instructor saves a
// question of a checked type (ADR-013, "Authoring"). Slice 10 (stack-api)
// adds the STACK adapter at CHECKER_STACK_URL, as the worker has it.
//
// The facade's module, src/checkers.ts, is loaded dynamically, so that before
// it exists each test fails by naming what is missing.

const CHECKERS_PATH = "../../src/checkers";

type ApiCheckerFacadeFactory = (config: Config, log?: (message: string) => void) => CheckerFacade;

async function createApiCheckerFacade(config: Config): Promise<CheckerFacade> {
	let module: Record<string, unknown>;
	try {
		module = (await import(/* @vite-ignore */ CHECKERS_PATH)) as Record<string, unknown>;
	} catch (error) {
		throw new Error(`src/checkers.ts did not load: ${String(error)}`);
	}
	if (typeof module.createApiCheckerFacade !== "function") {
		throw new Error("src/checkers.ts does not export a function createApiCheckerFacade");
	}
	return (module.createApiCheckerFacade as ApiCheckerFacadeFactory)(config, () => undefined);
}

type Reply = (muEd: { preSubmissionFeedback?: { enabled?: boolean } }) => unknown | "hang";

let server: Server | undefined;
// Stand-ins a test starts beside `server`, such as the evaluation and preview pools together.
const otherServers: Server[] = [];

afterEach(async () => {
	for (const other of otherServers.splice(0)) {
		other.closeAllConnections();
		await new Promise<void>((resolve) => other.close(() => resolve()));
	}
	if (server !== undefined) {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server?.close(() => resolve()));
		server = undefined;
	}
});

/** A stand-in for compareExpressions, recording the paths it is called on; it answers as the emulator does, or as plain HTTP when started so. */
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

/** A stand-in for the STACK API that passes every answer, recording the paths it is called on. */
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

describe("createApiCheckerFacade", () => {
	it("has the maths expression and STACK checkers", async () => {
		const facade = await createApiCheckerFacade(loadConfig({}));

		expect(facade.has("io.github.m-messer.engageed.maths-expression")).toBe(true);
		expect(facade.has("io.github.m-messer.engageed.stack")).toBe(true);
	});

	it("checks maths expressions with the container at CHECKER_MATHS_EXPRESSION_URL", async () => {
		const backend = await startBackend(compareExpressions);
		const facade = await createApiCheckerFacade(loadConfig({ CHECKER_MATHS_EXPRESSION_URL: backend.url }));

		const result = await facade.check("io.github.m-messer.engageed.maths-expression", { references: ["2x"], response: "x+x", settings: {} });

		expect(result.correct).toBe(true);
		expect(backend.paths.length).toBeGreaterThan(0);
		expect(backend.paths.every((path) => path === "/2015-03-31/functions/function/invocations")).toBe(true);
	});

	it("checks STACK answers with the STACK API at CHECKER_STACK_URL (F12 slice 10)", async () => {
		const backend = await startStackApi();
		const facade = await createApiCheckerFacade(loadConfig({ CHECKER_STACK_URL: backend.url }));

		const result = await facade.check("io.github.m-messer.engageed.stack", {
			references: ["(x-1)(x+1)"],
			response: "(x-1)(x+1)",
			settings: { answerTest: "AlgEquiv" },
		});

		expect(result.correct).toBe(true);
		expect(backend.paths).toEqual(["/grade"]);
	});

	it("posts straight to /evaluate when CHECKER_MATHS_EXPRESSION_TRANSPORT is http", async () => {
		const backend = await startBackend(compareExpressions, true);
		const facade = await createApiCheckerFacade(
			loadConfig({ CHECKER_MATHS_EXPRESSION_URL: backend.url, CHECKER_MATHS_EXPRESSION_TRANSPORT: "http" }),
		);

		const result = await facade.check("io.github.m-messer.engageed.maths-expression", { references: ["2x"], response: "x+x", settings: {} });

		expect(result.correct).toBe(true);
		expect(backend.paths.length).toBeGreaterThan(0);
		expect(backend.paths.every((path) => path === "/evaluate")).toBe(true);
	});

	it("gives each call CHECKER_TIMEOUT_MS", async () => {
		const backend = await startBackend(() => "hang");
		const facade = await createApiCheckerFacade(
			loadConfig({ CHECKER_MATHS_EXPRESSION_URL: backend.url, CHECKER_TIMEOUT_MS: "50" }),
		);

		await expect(facade.equivalent("io.github.m-messer.engageed.maths-expression", "x+x", "2x", {})).rejects.toBeInstanceOf(CheckerTimeoutError);
	});
});


// F13 "parse preview" (ADR-014): the preview route's facade is built from the
// same configuration, but its maths expression adapter points at the preview
// pool (CHECKER_MATHS_EXPRESSION_PREVIEW_URL and its own transport), and its
// STACK adapter at the STACK API. The module exports it as
// `createApiPreviewCheckerFacade(config, log?)`.

async function createApiPreviewCheckerFacade(config: Config): Promise<CheckerFacade> {
	let module: Record<string, unknown>;
	try {
		module = (await import(/* @vite-ignore */ CHECKERS_PATH)) as Record<string, unknown>;
	} catch (error) {
		throw new Error(`src/checkers.ts did not load: ${String(error)}`);
	}
	if (typeof module.createApiPreviewCheckerFacade !== "function") {
		throw new Error("src/checkers.ts does not export a function createApiPreviewCheckerFacade");
	}
	return (module.createApiPreviewCheckerFacade as ApiCheckerFacadeFactory)(config, () => undefined);
}

/** A stand-in for the STACK API's /validate that reads every answer back as `x`, recording the paths it is called on. */
async function startStackValidation(): Promise<{ url: string; paths: string[] }> {
	const paths: string[] = [];
	const standIn = createServer((request: IncomingMessage, response: ServerResponse) => {
		request.resume();
		request.on("end", () => {
			paths.push(request.url ?? "");
			response.writeHead(200, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ validation: "<p>Your last answer was interpreted as follows: \\[ x \\]</p>" }));
		});
	});
	otherServers.push(standIn);
	await new Promise<void>((resolve) => standIn.listen(0, "127.0.0.1", resolve));
	const { port } = standIn.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}`, paths };
}

describe("createApiPreviewCheckerFacade", () => {
	it("has the maths expression and STACK checkers", async () => {
		const facade = await createApiPreviewCheckerFacade(loadConfig({}));

		expect(facade.has("io.github.m-messer.engageed.maths-expression")).toBe(true);
		expect(facade.has("io.github.m-messer.engageed.stack")).toBe(true);
	});

	it("previews maths expressions with the container at CHECKER_MATHS_EXPRESSION_PREVIEW_URL, never the evaluation pool's", async () => {
		const preview = await startBackend(compareExpressions);
		const evaluation = createServer((_request, response) => {
			response.writeHead(500).end();
		});
		otherServers.push(evaluation);
		await new Promise<void>((resolve) => evaluation.listen(0, "127.0.0.1", resolve));
		const facade = await createApiPreviewCheckerFacade(
			loadConfig({
				CHECKER_MATHS_EXPRESSION_URL: `http://127.0.0.1:${(evaluation.address() as AddressInfo).port}`,
				CHECKER_MATHS_EXPRESSION_PREVIEW_URL: preview.url,
			}),
		);

		const result = await facade.preview("io.github.m-messer.engageed.maths-expression", "2x", {});

		expect(result).toEqual({ reading: "2x" });
		expect(preview.paths.length).toBeGreaterThan(0);
		expect(preview.paths.every((path) => path === "/2015-03-31/functions/function/invocations")).toBe(true);
	});

	it("posts straight to /evaluate when CHECKER_MATHS_EXPRESSION_PREVIEW_TRANSPORT is http, whatever the evaluation transport is", async () => {
		const backend = await startBackend(compareExpressions, true);
		const facade = await createApiPreviewCheckerFacade(
			loadConfig({
				CHECKER_MATHS_EXPRESSION_PREVIEW_URL: backend.url,
				CHECKER_MATHS_EXPRESSION_PREVIEW_TRANSPORT: "http",
				CHECKER_MATHS_EXPRESSION_TRANSPORT: "lambda-emulator",
			}),
		);

		const result = await facade.preview("io.github.m-messer.engageed.maths-expression", "2x", {});

		expect(result).toEqual({ reading: "2x" });
		expect(backend.paths.length).toBeGreaterThan(0);
		expect(backend.paths.every((path) => path === "/evaluate")).toBe(true);
	});

	it("previews STACK answers with the STACK API at CHECKER_STACK_URL, the same one the authoring facade uses", async () => {
		const backend = await startStackValidation();
		const facade = await createApiPreviewCheckerFacade(loadConfig({ CHECKER_STACK_URL: backend.url }));

		const result = await facade.preview("io.github.m-messer.engageed.stack", "x", { answerTest: "AlgEquiv" });

		expect(result).toEqual({ reading: "x" });
		expect(backend.paths).toEqual(["/validate"]);
	});

	it("gives each call CHECKER_TIMEOUT_MS", async () => {
		const backend = await startBackend(() => "hang");
		const facade = await createApiPreviewCheckerFacade(
			loadConfig({ CHECKER_MATHS_EXPRESSION_PREVIEW_URL: backend.url, CHECKER_TIMEOUT_MS: "50" }),
		);

		await expect(facade.preview("io.github.m-messer.engageed.maths-expression", "2x", {})).rejects.toBeInstanceOf(CheckerTimeoutError);
	});

	it("leaves the authoring facade on the evaluation pool: it never reaches the preview pool", async () => {
		const evaluation = await startBackend(compareExpressions);
		const preview = createServer((_request, response) => {
			response.writeHead(500).end();
		});
		otherServers.push(preview);
		const previewRequests: string[] = [];
		preview.on("request", (request) => previewRequests.push(request.url ?? ""));
		await new Promise<void>((resolve) => preview.listen(0, "127.0.0.1", resolve));
		const facade = await createApiCheckerFacade(
			loadConfig({
				CHECKER_MATHS_EXPRESSION_URL: evaluation.url,
				CHECKER_MATHS_EXPRESSION_PREVIEW_URL: `http://127.0.0.1:${(preview.address() as AddressInfo).port}`,
			}),
		);

		await facade.check("io.github.m-messer.engageed.maths-expression", { references: ["2x"], response: "x+x", settings: {} });

		expect(evaluation.paths.length).toBeGreaterThan(0);
		expect(previewRequests).toEqual([]);
	});
});
