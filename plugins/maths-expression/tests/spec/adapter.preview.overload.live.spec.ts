import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError } from "@engageed/plugin-sdk/server";
import { createCheckerFacade } from "@engageed/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createMathsExpressionChecker, type MathsExpressionCheckSettings } from "../../src/checker.js";
import { INVOCATIONS_PATH, MUED_VERSION } from "../support/lambda-emulator.js";

/**
 * A class typing at once against the live maths expression preview pool
 * (ADR-014). The proxy's queue timeout is short so that a preview handed to a
 * replica has stopped before its caller's time limit; otherwise the caller
 * abandons a call the emulator still runs, the proxy frees the slot, and the
 * next call crashes the emulator (ADR-012). This spec sends many more
 * previews at once than the pool takes, each through a facade with the API's
 * time limit, and expects each to read back or to fail as unavailable or
 * timed out, then expects a later batch to read back, which shows the
 * replicas are still healthy. It needs the preview proxy at
 * TEST_CHECKER_MATHS_EXPRESSION_PREVIEW_URL (default http://127.0.0.1:8092),
 * is skipped when nothing answers there, and fails instead under
 * REQUIRE_TEST_SERVICES=1.
 */

const run = promisify(execFile);

const servicesRequired = process.env.REQUIRE_TEST_SERVICES === "1";
const baseUrl = (process.env.TEST_CHECKER_MATHS_EXPRESSION_PREVIEW_URL ?? "http://127.0.0.1:8092").replace(/\/+$/, "");
const settings: MathsExpressionCheckSettings = {};

/** The compose project the live checker services run under, as the test stack's command names it. */
const COMPOSE_PROJECT = process.env.TEST_CHECKERS_COMPOSE_PROJECT ?? "engageed-checkers-test";

/** The API's checker time limit, CHECKER_TIMEOUT_MS. */
const CALLER_TIMEOUT_MS = 5_000;

/**
 * Many more previews than the pool's replicas take at once, and so many that
 * the queue holds a call for seconds, yet below the proxy's limit of 256
 * connections, which a larger burst would meet instead.
 */
const BURST_SIZE = 250;

/** How long to wait between the burst and the follow-up batch. */
const SETTLE_MS = 2_000;

/** A fraction of a power of a sum, which a replica reads in a few tens of milliseconds. */
const BURST_ANSWER = "\\frac{(x+y+z+1)^{40}}{(x+y+z+2)^{40}}";

const LIVE_TIMEOUT_MS = 90_000;

async function previewPoolAnswers(): Promise<boolean> {
	try {
		const response = await fetch(`${baseUrl}${INVOCATIONS_PATH}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				rawPath: "/evaluate",
				headers: { "X-Api-Version": MUED_VERSION },
				body: JSON.stringify({
					submission: { type: "MATH", content: { expression: "1" } },
					configuration: { params: { is_latex: true } },
					preSubmissionFeedback: { enabled: true },
				}),
			}),
			signal: AbortSignal.timeout(5_000),
		});
		return response.ok;
	} catch {
		return false;
	}
}

const reachable = await previewPoolAnswers();

/**
 * How many times the preview replicas have been restarted, or undefined when
 * Docker cannot say, in which case the follow-up batch is the only evidence.
 */
async function replicaRestarts(): Promise<number | undefined> {
	try {
		const listed = await run("docker", [
			"ps",
			"--all",
			"--quiet",
			"--filter",
			`label=com.docker.compose.project=${COMPOSE_PROJECT}`,
			"--filter",
			"label=com.docker.compose.service=checker-maths-expression-preview",
		]);
		const containers = listed.stdout.split("\n").filter((line) => line !== "");
		if (containers.length === 0) {
			return undefined;
		}
		const inspected = await run("docker", ["inspect", "--format", "{{.RestartCount}}", ...containers]);
		return inspected.stdout
			.split("\n")
			.filter((line) => line !== "")
			.reduce((total, line) => total + Number(line), 0);
	} catch {
		return undefined;
	}
}

describe.runIf(servicesRequired && !reachable)("the compareExpressions preview pool under load (required)", () => {
	it("can reach the compareExpressions preview proxy", () => {
		expect.fail(`REQUIRE_TEST_SERVICES=1 but no compareExpressions answered at ${baseUrl}`);
	});
});

describe.skipIf(!reachable)("a burst of previews against the live compareExpressions preview pool", () => {
	const facade = createCheckerFacade({
		checkers: { "io.github.m-messer.engageed.maths-expression": createMathsExpressionChecker({ url: baseUrl }) },
		timeoutMs: CALLER_TIMEOUT_MS,
	});

	function previewBatch(latexAnswers: string[]) {
		return Promise.allSettled(latexAnswers.map((latex) => facade.preview("io.github.m-messer.engageed.maths-expression", latex, settings)));
	}

	it(
		"settles every preview without crashing a replica, and still reads back afterwards",
		async () => {
			const restartsBefore = await replicaRestarts();

			const burst = await previewBatch(Array.from({ length: BURST_SIZE }, () => BURST_ANSWER));

			const burstOutcomes = burst.map((outcome) => (outcome.status === "fulfilled" ? "read" : (outcome.reason as Error).name));
			expect(burstOutcomes.filter((name) => name !== "read")).toSatisfy((names: string[]) =>
				names.every((name) => name === "CheckerUnavailableError" || name === "CheckerTimeoutError" || name === "CheckerRejectedError"),
			);

			// The pool serves some of the burst, so the burst reached it rather than failing at once.
			expect(burstOutcomes).toContain("read");

			await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

			expect(await replicaRestarts()).toBe(restartsBefore);

			const answers = ["x+1", "2xy", "\\frac{x^2}{2}", "\\sin(x)"];
			const followUp = await previewBatch(answers);
			const followUpOutcomes = followUp.map((outcome) =>
				outcome.status === "fulfilled" ? outcome.value.reading : (outcome.reason as Error).name,
			);
			expect(followUpOutcomes).toEqual(answers);
		},
		LIVE_TIMEOUT_MS,
	);
});
