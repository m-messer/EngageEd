import type { PresenterScreen, QuestionResultsEnvelope, ResponseCountUpdate, SessionState } from "@engageed/shared";
import { describe, expect, test, vi } from "vitest";
import type { Ref } from "vue";
import { mcqFullView, mcqResults, mcqStudentView, PRESENTER_SESSION_ID, presenterScreen, screenQuestion, stamp, stateOf, storedMcq } from "../../presenterFixtures";
import { uuid } from "../../questionFixtures";

/*
 * F19, slice web-screen (ADR-017, "Live updates"): the rules by which a
 * projector keeps its screen current between fetches. Screens and states are
 * ordered by `updatedAt`, as states are; a state the projector cannot draw
 * from what it holds (another question, results shown, the answer revealed,
 * or results hidden again) makes it fetch the screen again; answer counts
 * and results keep the highest version; and results are kept only while the
 * latest state has their question on screen with results shown, so a hide
 * that lands after a push still takes them away. The signed-in window hears
 * the instructor room, which gets results while they are hidden too, so it
 * takes only their answer count then.
 *
 * `createPresenterScreenState({ refetch })` in src/realtime/presenterScreen.ts
 * holds the screen as a ref, `screen`, and takes each thing the page hears
 * with `takeScreen`, `takeState`, `takeResponseCount` and `takeResults`,
 * calling `refetch` when the screen must be fetched again. Found by a glob,
 * so the spec fails on its absence rather than on an import.
 */

interface PresenterScreenState {
	screen: Readonly<Ref<PresenterScreen | null>>;
	takeScreen(screen: PresenterScreen): void;
	takeState(state: SessionState): void;
	takeResponseCount(update: ResponseCountUpdate): void;
	takeResults(results: QuestionResultsEnvelope): void;
}

type PresenterScreenModule = { createPresenterScreenState?: (options: { refetch: () => void }) => PresenterScreenState };

const MODULE = "../../../src/realtime/presenterScreen.ts";
const modules = import.meta.glob<PresenterScreenModule>("../../../src/realtime/presenterScreen.ts");

async function createState() {
	const load = modules[MODULE];
	expect(load, "src/realtime/presenterScreen.ts").toBeDefined();
	const loaded = await load?.();
	expect(loaded?.createPresenterScreenState, "its export createPresenterScreenState").toBeTypeOf("function");
	const refetch = vi.fn();
	const state = loaded!.createPresenterScreenState!({ refetch });
	return { state, refetch };
}

const q1 = storedMcq(1, "What is 2 + 2?");
const q2 = storedMcq(2, "Which are prime?");

/** Question 1 open, as students see it, nobody has answered. */
function studentScreen(updatedAt = stamp(1), responseCount = 0) {
	return presenterScreen({ updatedAt, question: screenQuestion({ id: q1.id, view: mcqStudentView(q1), responseCount }) });
}

/** Question 1 with its results shown: 2 and 1 answers, at results version `version`. */
function shownScreen(updatedAt = stamp(2), version = 1) {
	return presenterScreen({
		updatedAt,
		question: screenQuestion({ id: q1.id, view: mcqFullView(q1, false), resultsShown: true, responseCount: 3, results: mcqResults(q1, 2, 1, version) }),
	});
}

function countUpdate(version: number, responseCount: number, questionId = q1.id, sessionId = PRESENTER_SESSION_ID): ResponseCountUpdate {
	return { sessionId, questionId, version, responseCount };
}

function results(version: number, right: number, wrong: number, stored = q1): QuestionResultsEnvelope {
	return mcqResults(stored, right, wrong, version) as QuestionResultsEnvelope;
}

describe("screens and states are ordered by updatedAt", () => {
	test("holds the first screen it takes", async () => {
		const { state } = await createState();
		state.takeScreen(studentScreen());

		expect(state.screen.value?.question?.id).toBe(q1.id);
	});

	test("drops a screen older than the one held", async () => {
		const { state } = await createState();
		state.takeScreen(shownScreen(stamp(2)));
		state.takeScreen(studentScreen(stamp(1)));

		expect(state.screen.value?.question?.resultsShown).toBe(true);
	});

	test("takes a screen stamped as the one held, as a refetch brings newer counts without a new stamp", async () => {
		const { state } = await createState();
		state.takeScreen(studentScreen(stamp(1), 0));
		state.takeScreen(studentScreen(stamp(1), 4));

		expect(state.screen.value?.question?.responseCount).toBe(4);
	});

	test("ignores a state older than, or stamped as, the screen held, and fetches nothing", async () => {
		const { state, refetch } = await createState();
		const screen = studentScreen(stamp(5));
		state.takeScreen(screen);

		state.takeState(stateOf(screen, { currentQuestionId: q2.id, updatedAt: stamp(4) }));
		state.takeState(stateOf(screen, { currentQuestionId: null, questionPhase: null, updatedAt: stamp(5) }));

		expect(state.screen.value?.question?.id).toBe(q1.id);
		expect(refetch).not.toHaveBeenCalled();
	});
});

describe("a state the screen can be drawn from", () => {
	test("a cleared screen shows no question, without a fetch", async () => {
		const { state, refetch } = await createState();
		const screen = studentScreen();
		state.takeScreen(screen);

		state.takeState(stateOf(screen, { currentQuestionId: null, questionPhase: null, updatedAt: stamp(3) }));

		expect(state.screen.value?.question).toBeNull();
		expect(state.screen.value?.updatedAt).toBe(stamp(3));
		expect(refetch).not.toHaveBeenCalled();
	});

	test("an ended session shows that it has ended and no question", async () => {
		const { state } = await createState();
		const screen = studentScreen();
		state.takeScreen(screen);

		state.takeState(stateOf(screen, { status: "ended", currentQuestionId: null, questionPhase: null, updatedAt: stamp(3) }));

		expect(state.screen.value?.status).toBe("ended");
		expect(state.screen.value?.question).toBeNull();
	});

	test("closing the question on screen closes it, keeps its shown results and fetches nothing", async () => {
		const { state, refetch } = await createState();
		const screen = shownScreen();
		state.takeScreen(screen);

		state.takeState(stateOf(screen, { questionPhase: "closed", updatedAt: stamp(3) }));

		expect(state.screen.value?.question?.phase).toBe("closed");
		expect(state.screen.value?.question?.results?.questionId).toBe(q1.id);
		expect(refetch).not.toHaveBeenCalled();
	});
});

describe("a state the screen cannot be drawn from makes it fetch the screen again", () => {
	test("another question on screen", async () => {
		const { state, refetch } = await createState();
		const screen = shownScreen();
		state.takeScreen(screen);

		state.takeState(stateOf(screen, { currentQuestionId: q2.id, questionPhase: "open", resultsShown: false, updatedAt: stamp(3) }));

		expect(refetch).toHaveBeenCalledTimes(1);
		expect(state.screen.value?.question?.results ?? null, "the last question's results are not shown for the next").toBeNull();
	});

	test("results shown, which the screen carries only once they are (ADR-017)", async () => {
		const { state, refetch } = await createState();
		const screen = studentScreen();
		state.takeScreen(screen);

		state.takeState(stateOf(screen, { resultsShown: true, updatedAt: stamp(3) }));

		expect(refetch).toHaveBeenCalledTimes(1);
	});

	test("the answer revealed, which brings the explanation", async () => {
		const { state, refetch } = await createState();
		const screen = presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqStudentView(q1), phase: "closed" }) });
		state.takeScreen(screen);

		state.takeState(stateOf(screen, { answerRevealed: true, updatedAt: stamp(3) }));

		expect(refetch).toHaveBeenCalledTimes(1);
	});

	test("results hidden again before the answer is revealed: they go at once, and the screen is fetched as students see it", async () => {
		const { state, refetch } = await createState();
		const screen = shownScreen();
		state.takeScreen(screen);

		state.takeState(stateOf(screen, { resultsShown: false, updatedAt: stamp(3) }));

		expect(state.screen.value?.question?.results ?? null).toBeNull();
		expect(state.screen.value?.question?.resultsShown).toBe(false);
		expect(refetch).toHaveBeenCalledTimes(1);
	});
});

describe("answer counts keep the highest version", () => {
	test("takes a newer count for the question on screen and drops an older one", async () => {
		const { state } = await createState();
		state.takeScreen(studentScreen());

		state.takeResponseCount(countUpdate(3, 5));
		state.takeResponseCount(countUpdate(2, 4));
		expect(state.screen.value?.question?.responseCount).toBe(5);

		state.takeResponseCount(countUpdate(4, 6));
		expect(state.screen.value?.question?.responseCount).toBe(6);
	});

	test("drops a count older than the results the screen came with", async () => {
		const { state } = await createState();
		state.takeScreen(shownScreen(stamp(2), 5));

		state.takeResponseCount(countUpdate(4, 2));

		expect(state.screen.value?.question?.responseCount).toBe(3);
	});

	test("ignores a count for another question or another session", async () => {
		const { state } = await createState();
		state.takeScreen(studentScreen());

		state.takeResponseCount(countUpdate(1, 9, q2.id));
		state.takeResponseCount(countUpdate(1, 9, q1.id, uuid(901)));

		expect(state.screen.value?.question?.responseCount).toBe(0);
	});
});

describe("results are kept only while shown, by the highest version", () => {
	test("takes newer results of the question on screen while they are shown, with their answer count", async () => {
		const { state } = await createState();
		state.takeScreen(shownScreen(stamp(2), 1));

		state.takeResults(results(2, 4, 1));

		expect(state.screen.value?.question?.results?.version).toBe(2);
		expect(state.screen.value?.question?.responseCount).toBe(5);
	});

	test("drops results older than the ones held", async () => {
		const { state } = await createState();
		state.takeScreen(shownScreen(stamp(2), 3));

		state.takeResults(results(2, 9, 9));

		expect(state.screen.value?.question?.results?.version).toBe(3);
		expect(state.screen.value?.question?.responseCount).toBe(3);
	});

	test("ignores results of another question", async () => {
		const { state } = await createState();
		state.takeScreen(shownScreen(stamp(2), 1));

		state.takeResults(results(7, 5, 5, q2));

		expect(state.screen.value?.question?.results?.questionId).toBe(q1.id);
		expect(state.screen.value?.question?.responseCount).toBe(3);
	});

	test("while results are hidden, keeps no results but takes their answer count (the signed-in window hears the instructor room)", async () => {
		const { state } = await createState();
		state.takeScreen(studentScreen());

		state.takeResults(results(1, 2, 2));

		expect(state.screen.value?.question?.results ?? null).toBeNull();
		expect(state.screen.value?.question?.responseCount).toBe(4);
	});

	test("drops results a hide arrives after, and any pushed once it has", async () => {
		const { state } = await createState();
		const screen = shownScreen(stamp(2), 1);
		state.takeScreen(screen);
		state.takeResults(results(2, 3, 1));

		state.takeState(stateOf(screen, { resultsShown: false, updatedAt: stamp(3) }));
		expect(state.screen.value?.question?.results ?? null).toBeNull();

		state.takeResults(results(3, 4, 1));
		expect(state.screen.value?.question?.results ?? null, "a push the worker read the session for before the hide").toBeNull();
	});
});
