import { type CheckerFacade, CheckerRejectedError } from "@engageed/checkers";
import type { QuestionInput } from "@engageed/shared";
import { QuestionContentError, referencesToCheck } from "../question-types";
import { DependencyUnavailableError } from "./errors";

/** The 400 sentence of an accepted or teacher answer the checker cannot use, named as its type names it. */
export function referenceUnreadable(name: string): string {
	return `The checker could not make sense of ${name}. Check the maths and try again.`;
}

/**
 * Has the checker read each accepted or teacher answer in `input`, checked
 * against itself, before the question is saved (ADR-013, "Authoring"), so an
 * answer it cannot use is refused rather than marking every student wrong.
 * One at a time, in order, so each call has the whole time limit and the
 * first answer that fails is the one named.
 *
 * Throws `QuestionContentError` (400) for an answer the checker cannot read
 * or does not find equal to itself, and `DependencyUnavailableError` (503)
 * when the checker is unavailable, times out or was not given. Does nothing
 * for a type without a checker.
 */
export async function checkReferencesOnSave(checkers: CheckerFacade | undefined, input: QuestionInput): Promise<void> {
	const toCheck = referencesToCheck(input);
	if (toCheck === undefined) {
		return;
	}
	if (checkers === undefined) {
		throw new DependencyUnavailableError("checker");
	}
	for (const { latex, name } of toCheck.references) {
		let correct: boolean;
		try {
			({ correct } = await checkers.check(toCheck.type, { references: [latex], response: latex, settings: toCheck.settings }));
		} catch (error) {
			if (error instanceof CheckerRejectedError) {
				throw new QuestionContentError(referenceUnreadable(name));
			}
			// The facade's errors never carry an answer, so the cause is safe to log.
			throw new DependencyUnavailableError("checker", error);
		}
		if (!correct) {
			throw new QuestionContentError(referenceUnreadable(name));
		}
	}
}
