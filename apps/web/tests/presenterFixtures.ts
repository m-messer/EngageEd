import { type PresenterScreen, type PresenterScreenQuestion, presenterScreenSchema, type SessionState } from "@engageed/shared";
import { mcqQuestion, uuid, week3 } from "./questionFixtures";

// Screens of the presenter view (ADR-017) as `GET /api/sessions/:id/screen`
// sends them, for the F19 projector specs. Every screen is checked against
// `presenterScreenSchema`, so a fixture that breaks the contract fails where
// it is built, not in the component under test.

export const PRESENTER_SESSION_ID = uuid(900);
export const PRESENTER_JOIN_CODE = "K7PX3M";
export const MCQ_TYPE = "io.github.m-messer.engageed.mcq";

/** A stamp `minutes` after the session started, to order screens and states. */
export function stamp(minutes: number): string {
	return new Date(Date.parse("2026-11-17T10:00:00.000Z") + minutes * 60_000).toISOString();
}

/** A screen as the API sends it, checked against the contract: by default live, between questions. */
export function presenterScreen(overrides: Partial<PresenterScreen> = {}): PresenterScreen {
	return presenterScreenSchema.parse({
		sessionId: PRESENTER_SESSION_ID,
		status: "live",
		joinCode: PRESENTER_JOIN_CODE,
		collectionTitle: week3.title,
		updatedAt: stamp(0),
		question: null,
		...overrides,
	});
}

/** The question on screen, open, results hidden and answer not revealed unless told otherwise. */
export function screenQuestion(overrides: Partial<PresenterScreenQuestion> & Pick<PresenterScreenQuestion, "id" | "view">): PresenterScreenQuestion {
	return {
		number: 1,
		phase: "open",
		answerRevealed: false,
		resultsShown: false,
		responseCount: 0,
		results: null,
		...overrides,
	};
}

/** A stored multiple-choice question: option 1 ("Right n") is correct, option 2 ("Wrong n") is not. */
export function storedMcq(n = 1, prompt = `Question text ${n}`, explanation = "") {
	return mcqQuestion(n, { prompt, explanation });
}

/** The multiple-choice question as students see it: no option says whether it is correct. */
export function mcqStudentView(stored: ReturnType<typeof storedMcq>) {
	return {
		kind: "student" as const,
		question: {
			id: stored.id,
			prompt: stored.prompt,
			type: MCQ_TYPE,
			content: {
				allowMultiple: stored.content.allowMultiple,
				options: stored.content.options.map((option) => ({ id: option.id, text: option.text })),
			},
		},
	};
}

/** The multiple-choice question as the session pinned it, with its explanation only once revealed. */
export function mcqFullView(stored: ReturnType<typeof storedMcq>, revealed: boolean) {
	return { kind: "full" as const, question: { ...stored, explanation: revealed ? stored.explanation : "" } };
}

/** The multiple-choice question's results: `right` chose option 1, `wrong` option 2. */
export function mcqResults(stored: ReturnType<typeof storedMcq>, right: number, wrong: number, version = 1) {
	return {
		sessionId: PRESENTER_SESSION_ID,
		questionId: stored.id,
		type: MCQ_TYPE,
		version,
		responseCount: right + wrong,
		options: [
			{ optionId: stored.content.options[0].id, count: right },
			{ optionId: stored.content.options[1].id, count: wrong },
		],
	};
}

/** The `session:state` that matches a screen, changed by `overrides`. */
export function stateOf(screen: PresenterScreen, overrides: Partial<SessionState> = {}): SessionState {
	return {
		sessionId: screen.sessionId,
		status: screen.status,
		currentQuestionId: screen.question?.id ?? null,
		questionPhase: screen.question?.phase ?? null,
		answerRevealed: screen.question?.answerRevealed ?? false,
		resultsShown: screen.question?.resultsShown ?? false,
		updatedAt: screen.updatedAt,
		// F18's Q&A state, as a new session has it: off, and no slot on screen.
		qa: { open: false, slot: false, perMinute: 5 },
		...overrides,
	};
}
