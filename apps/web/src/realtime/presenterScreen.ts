/**
 * realtime/presenterScreen.ts
 *
 * Keeps a projector's screen current between fetches (ADR-017, "Live
 * updates"). Screens and states are ordered by `updatedAt`, as states are,
 * and an equal stamp is still taken from a screen, as a refetch brings newer
 * answer counts without a new stamp. A state the screen can be drawn from
 * (a close, a cleared screen, the end) changes it in place; one it cannot
 * (another question, results shown, the answer revealed, results hidden)
 * calls `refetch`, and what the projector must stop showing at once goes at
 * once. A screen of another session is taken whatever its stamp, as the
 * page has moved to it. Answer counts and results keep the highest version,
 * a fetched screen's too, and results are kept only while the latest state
 * has their question on screen with results shown, so a hide that lands
 * after a push still takes them away.
 * The signed-in window hears results while they are hidden too, so it
 * takes only their answer count then.
 */

import type { PresenterScreen, PresenterScreenQuestion, QuestionResultsEnvelope, ResponseCountUpdate, SessionState } from "@engageed/shared";
import { isNewer } from "@/api/sessions";
import { type Ref, shallowRef } from "vue";

export interface PresenterScreenState {
	screen: Readonly<Ref<PresenterScreen | null>>;
	takeScreen(screen: PresenterScreen): void;
	takeState(state: SessionState): void;
	takeResponseCount(update: ResponseCountUpdate): void;
	takeResults(results: QuestionResultsEnvelope): void;
}

export function createPresenterScreenState(options: { refetch: () => void }): PresenterScreenState {
	const screen = shallowRef<PresenterScreen | null>(null);
	/** The question the version below belongs to. */
	let versionQuestionId: string | null = null;
	/** The highest version of an answer count or results taken for that question. */
	let countVersion = -1;

	function heldQuestion(sessionId: string, questionId: string): PresenterScreenQuestion | null {
		const question = screen.value?.question ?? null;
		if (screen.value?.sessionId !== sessionId || question?.id !== questionId) {
			return null;
		}
		return question;
	}

	function replaceQuestion(question: PresenterScreenQuestion | null, updatedAt = screen.value!.updatedAt) {
		screen.value = { ...screen.value!, updatedAt, question };
	}

	function takeScreen(taken: PresenterScreen) {
		const held = screen.value;
		const sameSession = held !== null && held.sessionId === taken.sessionId;
		if (sameSession && isNewer(held.updatedAt, taken.updatedAt)) {
			return;
		}
		const questionId = taken.question?.id ?? null;
		if (!sameSession || questionId !== versionQuestionId) {
			versionQuestionId = questionId;
			countVersion = -1;
		}
		screen.value = { ...taken, question: keepingNewerCounts(held?.question ?? null, taken.question) };
	}

	/**
	 * The question a fetched screen brings, with the results and answer count
	 * held for it instead when they are of a higher version than its own, as
	 * a refetch can answer after a newer push.
	 */
	function keepingNewerCounts(previous: PresenterScreenQuestion | null, taken: PresenterScreenQuestion | null): PresenterScreenQuestion | null {
		const takenVersion = taken?.results?.version;
		if (!taken || takenVersion === undefined) {
			return taken;
		}
		if (takenVersion >= countVersion) {
			countVersion = takenVersion;
			return taken;
		}
		const heldResults = previous?.id === taken.id ? previous.results : null;
		const results = heldResults && heldResults.version > takenVersion ? heldResults : taken.results;
		return { ...taken, results, responseCount: previous?.id === taken.id ? previous.responseCount : taken.responseCount };
	}

	function takeState(state: SessionState) {
		const held = screen.value;
		if (!held || held.sessionId !== state.sessionId || !isNewer(state.updatedAt, held.updatedAt)) {
			return;
		}
		if (state.status === "ended" || state.currentQuestionId === null) {
			screen.value = { ...held, status: state.status, updatedAt: state.updatedAt, question: null };
			return;
		}
		const question = held.question;
		if (!question || question.id !== state.currentQuestionId) {
			// The last question's results must not show for the next while it is fetched.
			replaceQuestion(question ? { ...question, results: null } : null, state.updatedAt);
			options.refetch();
			return;
		}
		const mustRefetch = state.resultsShown !== question.resultsShown || state.answerRevealed !== question.answerRevealed;
		replaceQuestion({
			...question,
			phase: state.questionPhase ?? question.phase,
			answerRevealed: state.answerRevealed,
			resultsShown: state.resultsShown,
			results: state.resultsShown ? question.results : null,
		}, state.updatedAt);
		if (mustRefetch) {
			options.refetch();
		}
	}

	/** Takes an answer count for the question on screen if its version is the highest yet. */
	function takeCount(question: PresenterScreenQuestion, version: number, responseCount: number): PresenterScreenQuestion {
		if (version <= countVersion) {
			return question;
		}
		countVersion = version;
		return { ...question, responseCount };
	}

	function takeResponseCount(update: ResponseCountUpdate) {
		const question = heldQuestion(update.sessionId, update.questionId);
		if (question) {
			replaceQuestion(takeCount(question, update.version, update.responseCount));
		}
	}

	function takeResults(results: QuestionResultsEnvelope) {
		const question = heldQuestion(results.sessionId, results.questionId);
		if (!question) {
			return;
		}
		const counted = takeCount(question, results.version, results.responseCount);
		const newer = question.results === null || results.version > question.results.version;
		const kept = question.resultsShown && question.view.kind !== "unavailable" && newer;
		replaceQuestion(kept ? { ...counted, results } : counted);
	}

	return { screen, takeScreen, takeState, takeResponseCount, takeResults };
}
