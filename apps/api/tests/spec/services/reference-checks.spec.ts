import { describe, expect, it } from "vitest";
import { createCheckerFacade } from "@engageed/checkers";
import { createFakeChecker } from "@engageed/checkers/testing";
import { QuestionContentError } from "@engageed/plugin-sdk";
import type { QuestionInputEnvelope } from "@engageed/shared";
import { installedRegistry } from "../../../src/registry";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { checkReferencesOnSave } from "../../../src/services/reference-checks";

// The checks of an instructor's accepted answers on save (ADR-013,
// "Authoring"), past what the authoring acceptance spec covers through the
// route: how the facade's answers map to the route's errors, one at a time.

const mathsInput = (acceptedAnswers: string[]) =>
	({ type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify", content: { acceptedAnswers } }) as QuestionInputEnvelope;

const mcqInput = {
	type: "io.github.m-messer.engageed.mcq",
	prompt: "Which?",
	content: { options: [{ text: "A", correct: true }, { text: "B", correct: false }] },
} as QuestionInputEnvelope;

function facadeOver(fake: ReturnType<typeof createFakeChecker>) {
	return createCheckerFacade({ checkers: { "io.github.m-messer.engageed.maths-expression": fake }, timeoutMs: 200, log: () => undefined });
}

describe("checkReferencesOnSave", () => {
	it("checks each accepted answer against itself, one after another, in order", async () => {
		const fake = createFakeChecker({ mode: "answer", results: { a: { correct: true }, b: { correct: true } } });

		await checkReferencesOnSave(installedRegistry(), facadeOver(fake), mathsInput(["a", "b"]));

		expect(fake.calls.check).toEqual([
			{ references: ["a"], response: "a", settings: {} },
			{ references: ["b"], response: "b", settings: {} },
		]);
	});

	it("refuses an accepted answer the checker reads but does not find equal to itself, since no answer could then match it", async () => {
		const fake = createFakeChecker({ mode: "answer", results: { a: { correct: true } } });

		const failure = await checkReferencesOnSave(installedRegistry(), facadeOver(fake), mathsInput(["a", "b"])).catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(QuestionContentError);
		expect((failure as Error).message).toMatch(/accepted answer 2\b/);
	});

	it("stops at the first accepted answer the checker cannot read", async () => {
		const fake = createFakeChecker({ mode: "reject" });

		await expect(checkReferencesOnSave(installedRegistry(), facadeOver(fake), mathsInput(["a", "b"]))).rejects.toThrow(/accepted answer 1\b/);
		expect(fake.calls.check).toHaveLength(1);
	});

	it("is a dependency outage when no facade was given for a checked type", async () => {
		await expect(checkReferencesOnSave(installedRegistry(), undefined, mathsInput(["a"]))).rejects.toBeInstanceOf(DependencyUnavailableError);
	});

	it("does nothing for a type without a checker, even with no facade", async () => {
		await expect(checkReferencesOnSave(installedRegistry(), undefined, mcqInput)).resolves.toBeUndefined();
	});
});
