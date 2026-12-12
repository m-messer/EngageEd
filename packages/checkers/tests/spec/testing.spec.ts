import { describe, expect, it } from "vitest";
import { CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError } from "../../src/errors.js";
import { createFakeChecker } from "../../src/testing.js";


/** A checker's own settings, as a type with settings has them. */
interface TestCheckSettings {
	answerTest: string;
}

const settings: TestCheckSettings = { answerTest: "AlgEquiv" };

function freshSignal(): AbortSignal {
	return new AbortController().signal;
}

/** Resolves to "pending" when the promise has not settled after a short wait. */
async function stateAfterAWhile(promise: Promise<unknown>): Promise<string> {
	const settled = promise.then(
		() => "resolved",
		() => "rejected",
	);
	const pending = new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 30));
	return Promise.race([settled, pending]);
}

describe("createFakeChecker", () => {
	describe("answer mode", () => {
		it("answers check with the result configured for the response", async () => {
			const checker = createFakeChecker<TestCheckSettings>({
				mode: "answer",
				results: {
					"2(x+1)": { correct: true, canonical: "2\\left(x+1\\right)" },
					"2x+1": { correct: false, canonical: "2x+1" },
				},
			});

			await expect(
				checker.check({ references: ["2x+2"], response: "2(x+1)", settings }, freshSignal()),
			).resolves.toEqual({ correct: true, canonical: "2\\left(x+1\\right)" });
			await expect(
				checker.check({ references: ["2x+2"], response: "2x+1", settings }, freshSignal()),
			).resolves.toEqual({ correct: false, canonical: "2x+1" });
		});

		it("answers an unknown response as incorrect with no LaTeX read back", async () => {
			const checker = createFakeChecker<TestCheckSettings>({
				mode: "answer",
				results: { "2(x+1)": { correct: true } },
			});

			const result = await checker.check({ references: ["2x+2"], response: "x^2", settings }, freshSignal());

			expect(result).toEqual({ correct: false });
			expect(result).not.toHaveProperty("canonical");
		});

		it("answers every response as incorrect when it has no results table", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "answer" });

			await expect(
				checker.check({ references: ["2x+2"], response: "2x+2", settings }, freshSignal()),
			).resolves.toEqual({ correct: false });
		});

		it("says two identical answers are equivalent", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "answer" });

			await expect(checker.equivalent("x+1", "x+1", settings, freshSignal())).resolves.toBe(true);
		});

		it("says two answers in the same class are equivalent, in either order", async () => {
			const checker = createFakeChecker<TestCheckSettings>({
				mode: "answer",
				equivalentClasses: [
					["2(x+1)", "2x+2", "2+2x"],
					["x^2", "x\\cdot x"],
				],
			});

			await expect(checker.equivalent("2(x+1)", "2+2x", settings, freshSignal())).resolves.toBe(true);
			await expect(checker.equivalent("2+2x", "2(x+1)", settings, freshSignal())).resolves.toBe(true);
			await expect(checker.equivalent("x\\cdot x", "x^2", settings, freshSignal())).resolves.toBe(true);
		});

		it("says answers in different classes, or in none, are not equivalent", async () => {
			const checker = createFakeChecker<TestCheckSettings>({
				mode: "answer",
				equivalentClasses: [
					["2(x+1)", "2x+2"],
					["x^2", "x\\cdot x"],
				],
			});

			await expect(checker.equivalent("2x+2", "x^2", settings, freshSignal())).resolves.toBe(false);
			await expect(checker.equivalent("2x+2", "y", settings, freshSignal())).resolves.toBe(false);
			await expect(checker.equivalent("y", "z", settings, freshSignal())).resolves.toBe(false);
		});

		it("records every call in order with its arguments", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "answer" });
			const otherSettings: TestCheckSettings = { answerTest: "FacForm" };

			await checker.check({ references: ["2x+2", "2(x+1)"], response: "x", settings }, freshSignal());
			await checker.equivalent("a", "b", settings, freshSignal());
			await checker.check({ references: ["y"], response: "z", settings: otherSettings }, freshSignal());
			await checker.equivalent("c", "d", otherSettings, freshSignal());

			expect(checker.calls.check).toEqual([
				{ references: ["2x+2", "2(x+1)"], response: "x", settings },
				{ references: ["y"], response: "z", settings: otherSettings },
			]);
			expect(checker.calls.equivalent).toEqual([
				{ first: "a", second: "b", settings },
				{ first: "c", second: "d", settings: otherSettings },
			]);
		});
	});

	describe("preview in answer mode", () => {
		it("reads a LaTeX back as the previews table says", async () => {
			const checker = createFakeChecker<TestCheckSettings>({
				mode: "answer",
				previews: { "2xy": "2\\cdot x\\cdot y", "x/2": "\\frac{x}{2}" },
			});

			await expect(checker.preview("2xy", settings, freshSignal())).resolves.toEqual({ reading: "2\\cdot x\\cdot y" });
			await expect(checker.preview("x/2", settings, freshSignal())).resolves.toEqual({ reading: "\\frac{x}{2}" });
		});

		it("reads a LaTeX that is not in the table back unchanged", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "answer", previews: { "2xy": "2\\cdot x\\cdot y" } });

			await expect(checker.preview("x+1", settings, freshSignal())).resolves.toEqual({ reading: "x+1" });
		});

		it("reads every LaTeX back unchanged when it has no previews table", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "answer" });

			await expect(checker.preview("\\frac{1}{2}", settings, freshSignal())).resolves.toEqual({ reading: "\\frac{1}{2}" });
		});

		it("answers only the read-back, never a verdict", async () => {
			const checker = createFakeChecker<TestCheckSettings>({
				mode: "answer",
				results: { "2xy": { correct: true } },
				previews: { "2xy": "2\\cdot x\\cdot y" },
			});

			const result = await checker.preview("2xy", settings, freshSignal());

			expect(Object.keys(result)).toEqual(["reading"]);
		});

		it("records every preview in order with its LaTeX and settings, apart from the other calls", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "answer" });
			const otherSettings: TestCheckSettings = { answerTest: "FacForm" };

			await checker.preview("a", settings, freshSignal());
			await checker.check({ references: ["x"], response: "y", settings }, freshSignal());
			await checker.preview("b", otherSettings, freshSignal());

			expect(checker.calls.preview).toEqual([
				{ latex: "a", settings },
				{ latex: "b", settings: otherSettings },
			]);
			expect(checker.calls.check).toHaveLength(1);
			expect(checker.calls.equivalent).toHaveLength(0);
		});

		it("starts with no recorded previews", () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "answer" });

			expect(checker.calls.preview).toEqual([]);
		});
	});

	describe("hang mode", () => {
		it("does not settle a check until the signal fires, then rejects with the signal's reason", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "hang" });
			const controller = new AbortController();
			const reason = new Error("stop now");

			const call = checker.check({ references: ["x"], response: "x", settings }, controller.signal);
			call.catch(() => {});

			expect(await stateAfterAWhile(call)).toBe("pending");
			controller.abort(reason);
			await expect(call).rejects.toBe(reason);
		});

		it("does not settle an equivalent until the signal fires, then rejects with the signal's reason", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "hang" });
			const controller = new AbortController();
			const reason = new Error("stop now");

			const call = checker.equivalent("x", "x", settings, controller.signal);
			call.catch(() => {});

			expect(await stateAfterAWhile(call)).toBe("pending");
			controller.abort(reason);
			await expect(call).rejects.toBe(reason);
		});

		it("rejects with the timeout reason of a timeout signal", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "hang" });
			const signal = AbortSignal.timeout(10);

			const error = await checker
				.check({ references: ["x"], response: "x", settings }, signal)
				.catch((caught: unknown) => caught);

			expect(error).toBe(signal.reason);
			expect((error as Error).name).toBe("TimeoutError");
		});

		it("rejects at once when the signal has already fired", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "hang" });
			const reason = new Error("already stopped");

			await expect(checker.equivalent("x", "y", settings, AbortSignal.abort(reason))).rejects.toBe(reason);
		});

		it("does not settle a preview until the signal fires, then rejects with the signal's reason, and records it", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "hang" });
			const controller = new AbortController();
			const reason = new Error("stop now");

			const call = checker.preview("x", settings, controller.signal);
			call.catch(() => {});

			expect(await stateAfterAWhile(call)).toBe("pending");
			controller.abort(reason);
			await expect(call).rejects.toBe(reason);
			expect(checker.calls.preview).toEqual([{ latex: "x", settings }]);
		});
	});

	describe("fail mode", () => {
		it("rejects check, equivalent and preview as fetch does for an unreachable host, not with one of the facade's errors", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "fail" });

			const checkError = await checker
				.check({ references: ["x"], response: "x", settings }, freshSignal())
				.catch((caught: unknown) => caught);
			const equivalentError = await checker
				.equivalent("x", "y", settings, freshSignal())
				.catch((caught: unknown) => caught);

			const previewError = await checker.preview("x", settings, freshSignal()).catch((caught: unknown) => caught);

			for (const error of [checkError, equivalentError, previewError]) {
				expect(error).toBeInstanceOf(TypeError);
				expect((error as Error).message).toBe("fetch failed");
				expect(error).not.toBeInstanceOf(CheckerUnavailableError);
				expect(error).not.toBeInstanceOf(CheckerTimeoutError);
				expect(error).not.toBeInstanceOf(CheckerRejectedError);
			}
		});
	});

	describe("reject mode", () => {
		it("rejects preview with CheckerRejectedError, and records it", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "reject" });

			await expect(checker.preview("x^", settings, freshSignal())).rejects.toBeInstanceOf(CheckerRejectedError);
			expect(checker.calls.preview).toEqual([{ latex: "x^", settings }]);
		});

		it("rejects check and equivalent with CheckerRejectedError", async () => {
			const checker = createFakeChecker<TestCheckSettings>({ mode: "reject" });

			await expect(
				checker.check({ references: ["x"], response: "\\frac{", settings }, freshSignal()),
			).rejects.toBeInstanceOf(CheckerRejectedError);
			await expect(checker.equivalent("\\frac{", "x", settings, freshSignal())).rejects.toBeInstanceOf(
				CheckerRejectedError,
			);
		});
	});
});
