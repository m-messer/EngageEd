import { type CheckerFacade, CheckerRejectedError } from "@engageed/checkers";
import { callPlugin } from "@engageed/plugin-host";
import { QuestionContentError } from "@engageed/plugin-sdk";
import type { ReferenceToCheck } from "@engageed/plugin-sdk/server";
import { MAX_QUESTIONS_PER_COLLECTION, type QuestionInputEnvelope } from "@engageed/shared";
import type { ServerRegistry } from "../registry";
import { DependencyUnavailableError } from "./errors";
import {
	QuestionLimitError,
	QuestionOpenInSessionError,
	type QuestionStore,
	QuestionTypeChangeError,
	StoredQuestionNeedsNewerPluginError,
} from "./questions";

/** The 400 sentence of an accepted or teacher answer the checker cannot use, named as its type names it. */
export function referenceUnreadable(name: string): string {
	return `The checker could not make sense of ${name}. Check the maths and try again.`;
}

/**
 * The answers in what the instructor sent that its type's checker must read
 * before the question is saved, and the settings to read them with, from the
 * plugin's checker part (ADR-015); undefined for a type without one.
 * `input`'s content has been parsed by its type's input schema.
 */
function referencesToCheck(
	registry: ServerRegistry,
	input: QuestionInputEnvelope,
): { references: ReferenceToCheck[]; settings: unknown } | undefined {
	const checked = registry.plugin(input.type)?.checked;
	return checked && callPlugin(input.type, "listing the answers to check", () => checked.referencesToCheck(input.content), QuestionContentError);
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
export async function checkReferencesOnSave(
	registry: ServerRegistry,
	checkers: CheckerFacade | undefined,
	input: QuestionInputEnvelope,
): Promise<void> {
	const toCheck = referencesToCheck(registry, input);
	if (toCheck === undefined) {
		return;
	}
	if (checkers === undefined) {
		throw new DependencyUnavailableError("checker");
	}
	for (const { value, name } of toCheck.references) {
		let correct: boolean;
		try {
			({ correct } = await checkers.check(input.type, { references: [value], response: value, settings: toCheck.settings }));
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
	registry: ServerRegistry,
	questions: QuestionStore,
	checkers: CheckerFacade | undefined,
	ownerId: string,
	collectionId: string,
	input: QuestionInputEnvelope,
): Promise<void> {
	if (referencesToCheck(registry, input) === undefined) {
		return;
	}
	const existing = await questions.list(ownerId, collectionId);
	if (existing.length >= MAX_QUESTIONS_PER_COLLECTION) {
		throw new QuestionLimitError();
	}
	await checkReferencesOnSave(registry, checkers, input);
}

/**
 * `checkReferencesOnSave` for a replace, once the owner's question is found,
 * of the same type and not open in a session, so a replace the store would
 * refuse makes no checker call. False, with no checker call, when the
 * question is not the owner's or not in that collection. Throws
 * `StoredQuestionNeedsNewerPluginError`, `QuestionTypeChangeError` and
 * `QuestionOpenInSessionError`. The replace
 * itself still authorises its write and checks the lock again.
 */
export async function checkReferencesOnReplace(
	registry: ServerRegistry,
	questions: QuestionStore,
	checkers: CheckerFacade | undefined,
	ownerId: string,
	collectionId: string,
	questionId: string,
	input: QuestionInputEnvelope,
): Promise<boolean> {
	if (referencesToCheck(registry, input) === undefined) {
		return true;
	}
	const current = await questions.get(ownerId, collectionId, questionId);
	if (current === undefined) {
		return false;
	}
	if (current.needsNewerPlugin) {
		throw new StoredQuestionNeedsNewerPluginError(current.id);
	}
	if (current.type !== input.type) {
		throw new QuestionTypeChangeError();
	}
	if (current.inUse) {
		throw new QuestionOpenInSessionError();
	}
	await checkReferencesOnSave(registry, checkers, input);
	return true;
}
