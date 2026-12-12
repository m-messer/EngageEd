import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError } from "../../src/errors.js";
import { createCheckerFacade } from "../../src/facade.js";
import { createFakeChecker } from "../../src/testing.js";
import type { Checker, CheckRequest, CheckResult, PreviewResult } from "../../src/types.js";

/** The settings of a checker that takes none beyond the references. */
type MathsExpressionCheckSettings = Record<never, never>;

/** The settings of a checker that takes an answer test. */
interface StackCheckSettings {
	answerTest: string;
}

const RESPONSE = "2(x+1)";
const REFERENCE = "2x+2";
const SECRET_RESPONSE = "\\frac{secretresponse}{7}";
const SECRET_REFERENCE = "\\sqrt{secretreference}";

const mathsRequest: CheckRequest<MathsExpressionCheckSettings> = {
	references: [REFERENCE],
	response: RESPONSE,
	settings: {},
};

const stackSettings: StackCheckSettings = { answerTest: "AlgEquiv" };

const TIMEOUT_MS = 20;

/** A checker whose calls answer with the given results, recording each call's arguments and signal. */
function recordingChecker<Settings>(
	checkResult: CheckResult,
	equivalentResult: boolean,
): Checker<Settings> & {
	checkCalls: { request: CheckRequest<Settings>; signal: AbortSignal }[];
	equivalentCalls: { first: string; second: string; settings: Settings; signal: AbortSignal }[];
} {
	const checkCalls: { request: CheckRequest<Settings>; signal: AbortSignal }[] = [];
	const equivalentCalls: { first: string; second: string; settings: Settings; signal: AbortSignal }[] = [];
	return {
		checkCalls,
		equivalentCalls,
		async check(request, signal) {
			checkCalls.push({ request, signal });
			return checkResult;
		},
		async equivalent(first, second, settings, signal) {
			equivalentCalls.push({ first, second, settings, signal });
			return equivalentResult;
		},
	};
}

/** A checker whose calls both throw the given error. */
function throwingChecker<Settings>(error: unknown): Checker<Settings> {
	return {
		async check() {
			throw error;
		},
		async equivalent() {
			throw error;
		},
	};
}

/** A checker that waits for the signal and then rejects with its reason, recording the signals it got. */
function hangingChecker<Settings>(): Checker<Settings> & { signals: AbortSignal[] } {
	const signals: AbortSignal[] = [];
	function waitForAbort(signal: AbortSignal): Promise<never> {
		signals.push(signal);
		return new Promise((_resolve, reject) => {
			signal.addEventListener("abort", () => {
				reject(signal.reason);
			});
		});
	}
	return {
		signals,
		check(_request, signal) {
			return waitForAbort(signal);
		},
		equivalent(_first, _second, _settings, signal) {
			return waitForAbort(signal);
		},
	};
}

/** A checker that ignores its signal and never settles. */
function deafChecker<Settings>(): Checker<Settings> {
	return {
		check() {
			return new Promise(() => {});
		},
		equivalent() {
			return new Promise(() => {});
		},
	};
}

function networkError(): TypeError {
	const cause = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:8080"), { code: "ECONNREFUSED" });
	return new TypeError("fetch failed", { cause });
}

describe("createCheckerFacade", () => {
	describe("delegation", () => {
		it("passes a check request unchanged to the type's checker, with a signal, and returns its result", async () => {
			const result: CheckResult = { correct: true, canonical: "2\\left(x+1\\right)" };
			const checker = recordingChecker<MathsExpressionCheckSettings>(result, false);
			const facade = createCheckerFacade({ checkers: { mathsExpression: checker }, timeoutMs: 1000 });

			await expect(facade.check("mathsExpression", mathsRequest)).resolves.toEqual(result);

			expect(checker.checkCalls).toHaveLength(1);
			expect(checker.checkCalls[0]!.request).toEqual(mathsRequest);
			expect(checker.checkCalls[0]!.signal).toBeInstanceOf(AbortSignal);
			expect(checker.checkCalls[0]!.signal.aborted).toBe(false);
		});

		it("passes the arguments of equivalent unchanged to the type's checker and returns its answer", async () => {
			const checker = recordingChecker<StackCheckSettings>({ correct: false }, true);
			const facade = createCheckerFacade({ checkers: { stack: checker }, timeoutMs: 1000 });

			await expect(facade.equivalent("stack", RESPONSE, REFERENCE, stackSettings)).resolves.toBe(true);

			expect(checker.equivalentCalls).toHaveLength(1);
			expect(checker.equivalentCalls[0]).toMatchObject({ first: RESPONSE, second: REFERENCE, settings: stackSettings });
			expect(checker.equivalentCalls[0]!.signal).toBeInstanceOf(AbortSignal);
		});

		it("returns false from equivalent when the checker says the answers differ", async () => {
			const checker = recordingChecker<StackCheckSettings>({ correct: false }, false);
			const facade = createCheckerFacade({ checkers: { stack: checker }, timeoutMs: 1000 });

			await expect(facade.equivalent("stack", "x", "y", stackSettings)).resolves.toBe(false);
		});

		it("calls only the checker registered for the type asked for", async () => {
			const maths = recordingChecker<MathsExpressionCheckSettings>({ correct: true }, true);
			const stack = recordingChecker<StackCheckSettings>({ correct: false }, false);
			const facade = createCheckerFacade({ checkers: { mathsExpression: maths, stack }, timeoutMs: 1000 });

			await expect(
				facade.check("stack", { references: [REFERENCE], response: RESPONSE, settings: stackSettings }),
			).resolves.toEqual({ correct: false });

			expect(stack.checkCalls).toHaveLength(1);
			expect(maths.checkCalls).toHaveLength(0);
		});
	});

	describe("has", () => {
		it("is true only for the types with a registered checker", () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: recordingChecker({ correct: true }, true) },
				timeoutMs: 1000,
			});

			expect(facade.has("mathsExpression")).toBe(true);
			expect(facade.has("stack")).toBe(false);
		});

		it("is false for every type when no checker is registered", () => {
			const facade = createCheckerFacade({ checkers: {}, timeoutMs: 1000 });

			expect(facade.has("mathsExpression")).toBe(false);
			expect(facade.has("stack")).toBe(false);
		});
	});

	describe("a type without a checker", () => {
		it("rejects check with CheckerUnavailableError", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: recordingChecker({ correct: true }, true) },
				timeoutMs: 1000,
			});

			await expect(
				facade.check("stack", { references: [REFERENCE], response: RESPONSE, settings: stackSettings }),
			).rejects.toBeInstanceOf(CheckerUnavailableError);
		});

		it("rejects equivalent with CheckerUnavailableError", async () => {
			const facade = createCheckerFacade({ checkers: {}, timeoutMs: 1000 });

			await expect(facade.equivalent("mathsExpression", RESPONSE, REFERENCE, {})).rejects.toBeInstanceOf(
				CheckerUnavailableError,
			);
		});
	});

	describe("time limit", () => {
		it("aborts the signal of a check that hangs and rejects with CheckerTimeoutError", async () => {
			const checker = hangingChecker<MathsExpressionCheckSettings>();
			const facade = createCheckerFacade({ checkers: { mathsExpression: checker }, timeoutMs: TIMEOUT_MS });

			const outcome = facade.check("mathsExpression", mathsRequest).catch((error: unknown) => error);
			const error = await outcome;

			expect(error).toBeInstanceOf(CheckerTimeoutError);
			expect(checker.signals).toHaveLength(1);
			expect(checker.signals[0]!.aborted).toBe(true);
		});

		it("aborts the signal of an equivalent that hangs and rejects with CheckerTimeoutError", async () => {
			const checker = hangingChecker<StackCheckSettings>();
			const facade = createCheckerFacade({ checkers: { stack: checker }, timeoutMs: TIMEOUT_MS });

			const error = await facade.equivalent("stack", RESPONSE, REFERENCE, stackSettings).catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(CheckerTimeoutError);
			expect(checker.signals[0]!.aborted).toBe(true);
		});

		it("does not surface the raw abort error", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: hangingChecker() },
				timeoutMs: TIMEOUT_MS,
			});

			const error = await facade.check("mathsExpression", mathsRequest).catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(CheckerTimeoutError);
			expect((error as Error).name).toBe("CheckerTimeoutError");
			expect(error).not.toBeInstanceOf(DOMException);
		});

		it("rejects with CheckerTimeoutError on time even when the checker ignores its signal", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: deafChecker() },
				timeoutMs: TIMEOUT_MS,
			});

			const started = Date.now();
			const error = await facade.check("mathsExpression", mathsRequest).catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(CheckerTimeoutError);
			expect(Date.now() - started).toBeLessThan(2000);
		});

		it("does not time out a checker that answers within the limit", async () => {
			const checker: Checker<MathsExpressionCheckSettings> = {
				async check() {
					await new Promise((resolve) => setTimeout(resolve, 5));
					return { correct: true };
				},
				async equivalent() {
					return true;
				},
			};
			const facade = createCheckerFacade({ checkers: { mathsExpression: checker }, timeoutMs: 500 });

			await expect(facade.check("mathsExpression", mathsRequest)).resolves.toEqual({ correct: true });
		});

		it("gives each call its own signal, so one call timing out does not affect the next", async () => {
			let hang = true;
			const signals: AbortSignal[] = [];
			const checker: Checker<MathsExpressionCheckSettings> = {
				check(_request, signal) {
					signals.push(signal);
					if (hang) {
						return new Promise((_resolve, reject) => {
							signal.addEventListener("abort", () => {
								reject(signal.reason);
							});
						});
					}
					return Promise.resolve({ correct: true });
				},
				async equivalent() {
					return true;
				},
			};
			const facade = createCheckerFacade({ checkers: { mathsExpression: checker }, timeoutMs: TIMEOUT_MS });

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerTimeoutError);
			hang = false;
			await expect(facade.check("mathsExpression", mathsRequest)).resolves.toEqual({ correct: true });

			expect(signals).toHaveLength(2);
			expect(signals[0]).not.toBe(signals[1]);
			expect(signals[0]!.aborted).toBe(true);
			expect(signals[1]!.aborted).toBe(false);
		});
	});

	describe("error mapping", () => {
		it("turns a fetch failure into CheckerUnavailableError", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(networkError()) },
				timeoutMs: 1000,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerUnavailableError);
		});

		it("turns a refused connection into CheckerUnavailableError", async () => {
			const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:8080"), { code: "ECONNREFUSED" });
			const facade = createCheckerFacade({ checkers: { stack: throwingChecker(refused) }, timeoutMs: 1000 });

			await expect(facade.equivalent("stack", RESPONSE, REFERENCE, stackSettings)).rejects.toBeInstanceOf(
				CheckerUnavailableError,
			);
		});

		it("keeps CheckerRejectedError as it is", async () => {
			const rejected = new CheckerRejectedError();
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(rejected) },
				timeoutMs: 1000,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerRejectedError);
		});

		it("passes CheckerUnavailableError through", async () => {
			const unavailable = new CheckerUnavailableError();
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(unavailable) },
				timeoutMs: 1000,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerUnavailableError);
		});

		it("passes CheckerTimeoutError through", async () => {
			const timeout = new CheckerTimeoutError();
			const facade = createCheckerFacade({ checkers: { stack: throwingChecker(timeout) }, timeoutMs: 1000 });

			await expect(facade.equivalent("stack", RESPONSE, REFERENCE, stackSettings)).rejects.toBeInstanceOf(
				CheckerTimeoutError,
			);
		});

		it("turns any other error into CheckerUnavailableError", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(new RangeError("unexpected body")) },
				timeoutMs: 1000,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerUnavailableError);
		});

		it("turns a thrown non-error value into CheckerUnavailableError", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker("boom") },
				timeoutMs: 1000,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerUnavailableError);
		});

		it("does not copy an answer from an unknown error's message into the error it rejects with", async () => {
			const leaky = new Error(`could not handle ${SECRET_RESPONSE} against ${SECRET_REFERENCE}`);
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(leaky) },
				timeoutMs: 1000,
			});

			const error = await facade
				.check("mathsExpression", { references: [SECRET_REFERENCE], response: SECRET_RESPONSE, settings: {} })
				.catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(CheckerUnavailableError);
			expect((error as Error).message).not.toContain("secretresponse");
			expect((error as Error).message).not.toContain("secretreference");
		});
	});

	describe("logging", () => {
		function loggedText(log: ReturnType<typeof vi.fn>): string {
			return log.mock.calls.map((call) => String(call[0])).join("\n");
		}

		it("logs a failed check with the type and the error class", async () => {
			const log = vi.fn();
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(new CheckerRejectedError()) },
				timeoutMs: 1000,
				log,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerRejectedError);

			expect(log).toHaveBeenCalled();
			const text = loggedText(log);
			expect(text).toContain("mathsExpression");
			expect(text).toContain("CheckerRejectedError");
		});

		it("logs a timed out equivalent with the type and CheckerTimeoutError", async () => {
			const log = vi.fn();
			const facade = createCheckerFacade({ checkers: { stack: hangingChecker() }, timeoutMs: TIMEOUT_MS, log });

			await expect(facade.equivalent("stack", RESPONSE, REFERENCE, stackSettings)).rejects.toBeInstanceOf(
				CheckerTimeoutError,
			);

			const text = loggedText(log);
			expect(text).toContain("stack");
			expect(text).toContain("CheckerTimeoutError");
		});

		it("logs an unavailable checker with the type and CheckerUnavailableError", async () => {
			const log = vi.fn();
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(networkError()) },
				timeoutMs: 1000,
				log,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerUnavailableError);

			const text = loggedText(log);
			expect(text).toContain("mathsExpression");
			expect(text).toContain("CheckerUnavailableError");
		});

		it("logs a missing checker with the type", async () => {
			const log = vi.fn();
			const facade = createCheckerFacade({ checkers: {}, timeoutMs: 1000, log });

			await expect(facade.equivalent("stack", RESPONSE, REFERENCE, stackSettings)).rejects.toBeInstanceOf(
				CheckerUnavailableError,
			);

			expect(loggedText(log)).toContain("stack");
		});

		it("never logs the response or the references of a failed check, even when the error message holds them", async () => {
			const log = vi.fn();
			const leaky = new Error(`could not handle ${SECRET_RESPONSE} against ${SECRET_REFERENCE}`);
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(leaky) },
				timeoutMs: 1000,
				log,
			});

			await expect(
				facade.check("mathsExpression", { references: [SECRET_REFERENCE], response: SECRET_RESPONSE, settings: {} }),
			).rejects.toBeInstanceOf(CheckerUnavailableError);

			expect(log).toHaveBeenCalled();
			const text = loggedText(log);
			expect(text).not.toContain("secretresponse");
			expect(text).not.toContain("secretreference");
		});

		it("never logs either answer of a failed equivalent", async () => {
			const log = vi.fn();
			const facade = createCheckerFacade({
				checkers: { stack: throwingChecker(new CheckerRejectedError(`cannot read ${SECRET_RESPONSE}`)) },
				timeoutMs: 1000,
				log,
			});

			await expect(
				facade.equivalent("stack", SECRET_RESPONSE, SECRET_REFERENCE, stackSettings),
			).rejects.toBeInstanceOf(CheckerRejectedError);

			expect(log).toHaveBeenCalled();
			const text = loggedText(log);
			expect(text).not.toContain("secretresponse");
			expect(text).not.toContain("secretreference");
		});

		it("logs a successful check with its type but not its answers or the read-back LaTeX", async () => {
			const log = vi.fn();
			const checker = recordingChecker<MathsExpressionCheckSettings>(
				{ correct: true, canonical: "\\frac{secretreadback}{7}" },
				true,
			);
			const facade = createCheckerFacade({ checkers: { mathsExpression: checker }, timeoutMs: 1000, log });

			await facade.check("mathsExpression", { references: [SECRET_REFERENCE], response: SECRET_RESPONSE, settings: {} });

			expect(log).toHaveBeenCalled();
			const text = loggedText(log);
			expect(text).toContain("mathsExpression");
			expect(text).not.toContain("secretresponse");
			expect(text).not.toContain("secretreference");
			expect(text).not.toContain("secretreadback");
		});

		it("works without a log function", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: throwingChecker(networkError()) },
				timeoutMs: 1000,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerUnavailableError);
		});
	});

	describe("preview", () => {
		it("passes the LaTeX and the settings unchanged to the type's checker, with a signal, and returns its read-back", async () => {
			const calls: { latex: string; settings: StackCheckSettings; signal: AbortSignal }[] = [];
			const checker: Checker<StackCheckSettings> = {
				...recordingChecker<StackCheckSettings>({ correct: false }, false),
				async preview(latex, settings, signal) {
					calls.push({ latex, settings, signal });
					return { reading: "2\\cdot x" };
				},
			};
			const facade = createCheckerFacade({ checkers: { stack: checker }, timeoutMs: 1000 });

			await expect(facade.preview("stack", "2x", stackSettings)).resolves.toEqual({ reading: "2\\cdot x" });

			expect(calls).toHaveLength(1);
			expect(calls[0]).toMatchObject({ latex: "2x", settings: stackSettings });
			expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
			expect(calls[0]!.signal.aborted).toBe(false);
		});

		it("keeps a rejection's mark that the answer is written in a form the checker cannot check", async () => {
			const checker: Checker<StackCheckSettings> = {
				...recordingChecker<StackCheckSettings>({ correct: false }, false),
				async preview() {
					throw new CheckerRejectedError("outside the supported set", { unsupportedForm: true });
				},
			};
			const facade = createCheckerFacade({ checkers: { stack: checker }, timeoutMs: 1000 });

			const error = await facade.preview("stack", "\\int x", stackSettings).catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(CheckerRejectedError);
			expect((error as CheckerRejectedError).unsupportedForm).toBe(true);
		});

		it("leaves a plain rejection unmarked", () => {
			expect(new CheckerRejectedError().unsupportedForm).toBe(false);
		});

		it("rejects with CheckerUnavailableError when the type's checker has no preview", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: recordingChecker({ correct: true }, true) },
				timeoutMs: 1000,
			});

			await expect(facade.preview("mathsExpression", RESPONSE, {})).rejects.toBeInstanceOf(CheckerUnavailableError);
		});

		it("rejects with CheckerUnavailableError for a type without a checker", async () => {
			const facade = createCheckerFacade({ checkers: {}, timeoutMs: 1000 });

			await expect(facade.preview("stack", RESPONSE, stackSettings)).rejects.toBeInstanceOf(CheckerUnavailableError);
		});

		it("keeps CheckerRejectedError, so an unreadable answer is told apart from an outage", async () => {
			const checker: Checker<MathsExpressionCheckSettings> = {
				...throwingChecker<MathsExpressionCheckSettings>(new CheckerRejectedError()),
				async preview() {
					throw new CheckerRejectedError();
				},
			};
			const facade = createCheckerFacade({ checkers: { mathsExpression: checker }, timeoutMs: 1000 });

			await expect(facade.preview("mathsExpression", "x^", {})).rejects.toBeInstanceOf(CheckerRejectedError);
		});

		it("aborts the signal of a preview that hangs and rejects with CheckerTimeoutError", async () => {
			const signals: AbortSignal[] = [];
			const checker: Checker<MathsExpressionCheckSettings> = {
				...deafChecker<MathsExpressionCheckSettings>(),
				preview(_latex, _settings, signal) {
					signals.push(signal);
					return new Promise(() => {});
				},
			};
			const facade = createCheckerFacade({ checkers: { mathsExpression: checker }, timeoutMs: TIMEOUT_MS });

			await expect(facade.preview("mathsExpression", RESPONSE, {})).rejects.toBeInstanceOf(CheckerTimeoutError);
			expect(signals[0]!.aborted).toBe(true);
		});

		it("turns any other error into CheckerUnavailableError and logs neither the LaTeX nor the read-back", async () => {
			const log = vi.fn();
			const checker: Checker<MathsExpressionCheckSettings> = {
				...recordingChecker<MathsExpressionCheckSettings>({ correct: true }, true),
				async preview() {
					throw new Error(`could not read ${SECRET_RESPONSE}`);
				},
			};
			const facade = createCheckerFacade({ checkers: { mathsExpression: checker }, timeoutMs: 1000, log });

			const error = await facade.preview("mathsExpression", SECRET_RESPONSE, {}).catch((caught: unknown) => caught);

			expect(error).toBeInstanceOf(CheckerUnavailableError);
			expect((error as Error).message).not.toContain("secretresponse");
			const text = log.mock.calls.map((call) => String(call[0])).join("\n");
			expect(text).toContain("mathsExpression");
			expect(text).toContain("preview");
			expect(text).not.toContain("secretresponse");
		});
	});

	describe("with the fake checker", () => {
		it("reports a fake that fails as CheckerUnavailableError", async () => {
			const facade = createCheckerFacade({
				checkers: { mathsExpression: createFakeChecker<MathsExpressionCheckSettings>({ mode: "fail" }) },
				timeoutMs: 1000,
			});

			await expect(facade.check("mathsExpression", mathsRequest)).rejects.toBeInstanceOf(CheckerUnavailableError);
		});

		it("reports a fake that hangs as CheckerTimeoutError", async () => {
			const facade = createCheckerFacade({
				checkers: { stack: createFakeChecker<StackCheckSettings>({ mode: "hang" }) },
				timeoutMs: TIMEOUT_MS,
			});

			await expect(facade.equivalent("stack", RESPONSE, REFERENCE, stackSettings)).rejects.toBeInstanceOf(
				CheckerTimeoutError,
			);
		});
	});
});

/*
 * F14, slice checker-contract (ADR-015, "The checker contract, opened"):
 * contract version 1 carries the type's own payload and names the
 * read-backs for what they are, and the facade is built from an open
 * record of adapters keyed by any installed plugin's type, so it no longer
 * lists the types itself.
 */
describe("checker contract version 1 (K1, K2)", () => {
	const OPEN_TYPE = "org.example.short-checked";

	/** A checker of the open type that reads every answer back in its own notation. */
	function readingBackChecker(): Checker<Record<never, never>> & { requests: unknown[] } {
		const requests: unknown[] = [];
		return {
			requests,
			async check(request) {
				requests.push(request);
				return { correct: true, canonical: "forty two" };
			},
			async equivalent(first, second) {
				return first.trim().toLowerCase() === second.trim().toLowerCase();
			},
			async preview(answer) {
				return { reading: answer.trim().toLowerCase() };
			},
		};
	}

	/** The facade over adapters keyed by a type no closed list names; cast, as the closed list still types it until K2 lands. */
	function openFacade(checkers: Record<string, Checker<unknown>>) {
		return createCheckerFacade({ checkers, timeoutMs: 1000 } as unknown as Parameters<typeof createCheckerFacade>[0]);
	}

	/** The facade's calls by a type of any name, as the open contract types them. */
	type OpenFacade = {
		check(type: string, request: CheckRequest<unknown>): Promise<CheckResult>;
		equivalent(type: string, first: string, second: string, settings: unknown): Promise<boolean>;
		preview(type: string, answer: string, settings: unknown): Promise<PreviewResult>;
		has(type: string): boolean;
	};

	function asOpen(facade: ReturnType<typeof createCheckerFacade>): OpenFacade {
		return facade as unknown as OpenFacade;
	}

	it("types a check's result as the canonical read-back and a preview's as the reading", () => {
		expectTypeOf<CheckResult>().toEqualTypeOf<{ correct: boolean; canonical?: string }>();
		expectTypeOf<PreviewResult>().toEqualTypeOf<{ reading: string }>();
	});

	it("types a request's references and response as the type's payload, a string unless the type says otherwise", () => {
		type StructuredPayload = { text: string };
		expectTypeOf<CheckRequest<MathsExpressionCheckSettings>["references"]>().toEqualTypeOf<string[]>();
		expectTypeOf<CheckRequest<MathsExpressionCheckSettings>["response"]>().toEqualTypeOf<string>();
		expectTypeOf<CheckRequest<StackCheckSettings, StructuredPayload>["references"]>().toEqualTypeOf<StructuredPayload[]>();
		expectTypeOf<CheckRequest<StackCheckSettings, StructuredPayload>["response"]>().toEqualTypeOf<StructuredPayload>();
		expectTypeOf<CheckRequest<StackCheckSettings, StructuredPayload>["settings"]>().toEqualTypeOf<StackCheckSettings>();
	});

	it("checks with an adapter keyed by any plugin type, passing its canonical read-back through", async () => {
		const checker = readingBackChecker();
		const facade = asOpen(openFacade({ [OPEN_TYPE]: checker }));
		const request: CheckRequest<unknown> = { references: ["42"], response: " Forty Two ", settings: {} };

		await expect(facade.check(OPEN_TYPE, request)).resolves.toEqual({ correct: true, canonical: "forty two" });
		expect(checker.requests).toEqual([request]);
	});

	it("previews with an adapter keyed by any plugin type, passing its reading through", async () => {
		const facade = asOpen(openFacade({ [OPEN_TYPE]: readingBackChecker() }));

		await expect(facade.preview(OPEN_TYPE, " Forty Two ", {})).resolves.toEqual({ reading: "forty two" });
	});

	it("compares answers with an adapter keyed by any plugin type, and says it has one", async () => {
		const facade = asOpen(openFacade({ [OPEN_TYPE]: readingBackChecker() }));

		await expect(facade.equivalent(OPEN_TYPE, "Yes", " yes", {})).resolves.toBe(true);
		expect(facade.has(OPEN_TYPE)).toBe(true);
	});

	it("passes a structured payload to the adapter unchanged", async () => {
		const checker = readingBackChecker();
		const facade = asOpen(openFacade({ [OPEN_TYPE]: checker }));
		const request = { references: [{ text: "42" }], response: { text: "forty two" }, settings: {} };

		await facade.check(OPEN_TYPE, request as unknown as CheckRequest<unknown>);

		expect(checker.requests).toEqual([request]);
	});

	it("fails every call for a type without an adapter as CheckerUnavailableError, and says it has none", async () => {
		const facade = asOpen(openFacade({ [OPEN_TYPE]: readingBackChecker() }));
		const missing = "org.example.not-installed";

		expect(facade.has(missing)).toBe(false);
		await expect(facade.check(missing, { references: ["a"], response: "a", settings: {} })).rejects.toBeInstanceOf(
			CheckerUnavailableError,
		);
		await expect(facade.equivalent(missing, "a", "a", {})).rejects.toBeInstanceOf(CheckerUnavailableError);
		await expect(facade.preview(missing, "a", {})).rejects.toBeInstanceOf(CheckerUnavailableError);
	});

	it.each(["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"])(
		"never takes the object prototype's %s for an adapter",
		async (prototypeKey) => {
			const facade = asOpen(openFacade({ [OPEN_TYPE]: readingBackChecker() }));

			expect(facade.has(prototypeKey)).toBe(false);
			await expect(facade.check(prototypeKey, { references: ["a"], response: "a", settings: {} })).rejects.toBeInstanceOf(
				CheckerUnavailableError,
			);
			await expect(facade.preview(prototypeKey, "a", {})).rejects.toBeInstanceOf(CheckerUnavailableError);
		},
	);
});
