import type { QuestionResultsEnvelope } from "@engageed/shared";
import { describe, expect, test, vi } from "vitest";
import { createPresenterScreenState } from "../../../src/realtime/presenterScreen";
import { mcqFullView, mcqResults, mcqStudentView, presenterScreen, screenQuestion, stamp, storedMcq } from "../../presenterFixtures";
import { uuid } from "../../questionFixtures";

/*
 * F19 review findings on the projector's screen state (ADR-017, "Live
 * updates"): a screen of another session than the one held is taken whatever
 * its stamp, as the page has moved to that session; and a refetch that
 * answered before the latest results arrived does not take them back.
 */

const OTHER_SESSION_ID = uuid(901);

const q1 = storedMcq(1, "What is 2 + 2?");

function createState() {
	return createPresenterScreenState({ refetch: vi.fn() });
}

/** Question 1 with its results shown, at results version `version`. */
function shownScreen(updatedAt: string, version: number, right: number, wrong: number) {
	return presenterScreen({
		updatedAt,
		question: screenQuestion({ id: q1.id, view: mcqFullView(q1, false), resultsShown: true, responseCount: right + wrong, results: mcqResults(q1, right, wrong, version) }),
	});
}

describe("a screen of another session", () => {
	test("is taken even when stamped before the one held", () => {
		const { screen, takeScreen } = createState();
		takeScreen(presenterScreen({ updatedAt: stamp(9) }));

		takeScreen(presenterScreen({ sessionId: OTHER_SESSION_ID, updatedAt: stamp(1), joinCode: "QW3RTY" }));

		expect(screen.value?.sessionId).toBe(OTHER_SESSION_ID);
		expect(screen.value?.joinCode).toBe("QW3RTY");
	});

	test("starts its answer counts afresh, though its question has the same id", () => {
		const { screen, takeScreen, takeResponseCount } = createState();
		takeScreen(shownScreen(stamp(2), 8, 5, 3));

		const other = presenterScreen({
			sessionId: OTHER_SESSION_ID,
			updatedAt: stamp(1),
			question: screenQuestion({ id: q1.id, view: mcqStudentView(q1), responseCount: 0 }),
		});
		takeScreen(other);
		takeResponseCount({ sessionId: OTHER_SESSION_ID, questionId: q1.id, version: 1, responseCount: 1 });

		expect(screen.value?.question?.responseCount).toBe(1);
	});
});

describe("a refetch that answered before the latest results", () => {
	test("keeps the newer results and answer count held for the same question", () => {
		const { screen, takeScreen, takeResults } = createState();
		takeScreen(shownScreen(stamp(2), 1, 2, 1));
		takeResults(mcqResults(q1, 6, 2, 3) as QuestionResultsEnvelope);

		takeScreen(shownScreen(stamp(2), 2, 4, 1));

		expect(screen.value?.question?.results?.version).toBe(3);
		expect(screen.value?.question?.responseCount).toBe(8);
	});

	test("takes the rest of the screen it brings", () => {
		const { screen, takeScreen, takeResults } = createState();
		takeScreen(shownScreen(stamp(2), 1, 2, 1));
		takeResults(mcqResults(q1, 6, 2, 3) as QuestionResultsEnvelope);

		const revealed = shownScreen(stamp(4), 2, 4, 1);
		takeScreen({ ...revealed, question: { ...revealed.question!, view: mcqFullView(q1, true), answerRevealed: true } });

		expect(screen.value?.question?.answerRevealed).toBe(true);
		expect(screen.value?.question?.results?.version).toBe(3);
	});

	test("still takes newer results than those held", () => {
		const { screen, takeScreen } = createState();
		takeScreen(shownScreen(stamp(2), 3, 2, 1));

		takeScreen(shownScreen(stamp(2), 4, 5, 1));

		expect(screen.value?.question?.results?.version).toBe(4);
		expect(screen.value?.question?.responseCount).toBe(6);
	});
});
