import { type CheckerFacade, CheckerRejectedError } from "@engageed/checkers";
import { MAX_QUESTIONS_PER_COLLECTION, type QuestionInput } from "@engageed/shared";
import { QuestionContentError, referencesToCheck } from "../question-types";
import { DependencyUnavailableError } from "./errors";
import { QuestionLimitError, QuestionOpenInSessionError, type QuestionStore, QuestionTypeChangeError } from "./questions";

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

/**
 * `checkReferencesOnSave` for a create, once the owner's collection has room
 * for the question, so a create the store would refuse makes no checker
 * call. Throws `CollectionNotFoundError` for a collection that is not the
 * owner's and `QuestionLimitError` for a full one. The create itself still
 * authorises its write, so this read only saves the checker's time.
 */
export async function checkReferencesOnCreate(
	questions: QuestionStore,
	checkers: CheckerFacade | undefined,
	ownerId: string,
	collectionId: string,
	input: QuestionInput,
): Promise<void> {
	if (referencesToCheck(input) === undefined) {
		return;
	}
	const existing = await questions.list(ownerId, collectionId);
	if (existing.length >= MAX_QUESTIONS_PER_COLLECTION) {
		throw new QuestionLimitError();
	}
	await checkReferencesOnSave(checkers, input);
}

/**
 * `checkReferencesOnSave` for a replace, once the owner's question is found,
 * of the same type and not open in a session, so a replace the store would
 * refuse makes no checker call. False, with no checker call, when the
 * question is not the owner's or not in that collection. Throws
 * `QuestionTypeChangeError` and `QuestionOpenInSessionError`. The replace
 * itself still authorises its write and checks the lock again.
 */
export async function checkReferencesOnReplace(
	questions: QuestionStore,
	checkers: CheckerFacade | undefined,
	ownerId: string,
	collectionId: string,
	questionId: string,
	input: QuestionInput,
): Promise<boolean> {
	if (referencesToCheck(input) === undefined) {
		return true;
	}
	const current = await questions.get(ownerId, collectionId, questionId);
	if (current === undefined) {
		return false;
	}
	if (current.type !== input.type) {
		throw new QuestionTypeChangeError();
	}
	if (current.inUse) {
		throw new QuestionOpenInSessionError();
	}
	await checkReferencesOnSave(checkers, input);
	return true;
}
