import type { StackAnswerTest } from "@engageed/shared";

/**
 * The checker contract (ADR-012), version 1, which F14 freezes as part of
 * plugin contract v1. A checker decides whether pieces of maths are the same
 * answer. Every input is LaTeX, as the maths input sends it.
 */

/** One call to `check`: is the response the same answer as one of the references? */
export interface CheckRequest<Settings> {
	/** The type's accepted or teacher answers, as LaTeX. */
	references: string[];
	/** The student's answer, as LaTeX. */
	response: string;
	/** The question type's own settings, such as STACK's answer test. */
	settings: Settings;
}

/** What `check` answers. It carries no feedback text: that is the question type's business. */
export interface CheckResult {
	correct: boolean;
	/** The response as the backend read it back, as LaTeX, when the backend gives one. */
	responseLatex?: string;
}

/**
 * What `preview` answers for an answer the backend can read: the answer as
 * the backend read it back, as LaTeX (ADR-014). It is never a verdict.
 */
export interface PreviewResult {
	latex: string;
}

/**
 * A checker adapter, one per question type with a checker. Every method must
 * stop work and reject when the signal fires.
 */
export interface Checker<Settings> {
	/** Whether the request's response is correct against its references. */
	check(request: CheckRequest<Settings>, signal: AbortSignal): Promise<CheckResult>;
	/** Whether two answers are the same answer under the settings. Grouping (ADR-013) is built on it. */
	equivalent(first: string, second: string, settings: Settings, signal: AbortSignal): Promise<boolean>;
	/**
	 * How the backend reads a student's answer before it is sent (ADR-014),
	 * rejecting with `CheckerRejectedError` when it cannot read it. Optional:
	 * the facade reports a checker without it as unavailable.
	 */
	preview?(latex: string, settings: Settings, signal: AbortSignal): Promise<PreviewResult>;
}

/**
 * The question types that have a checker, both of which the question-type
 * unions in `@engageed/shared` include. F14 replaces this list with the types
 * the plugin registry declares as checked.
 */
export type CheckedQuestionType = "mathsExpression" | "stack";

/** The settings the maths expression checker takes: none beyond the references. */
export type MathsExpressionCheckSettings = Record<never, never>;

/** The settings the STACK checker takes: the answer test the instructor chose. */
export interface StackCheckSettings {
	answerTest: StackAnswerTest;
}

/** The settings each checked question type's checker takes. */
export interface CheckerSettingsByType {
	mathsExpression: MathsExpressionCheckSettings;
	stack: StackCheckSettings;
}

/** The adapter registry: for each checked type, a checker taking that type's settings. */
export type CheckerRegistry = {
	[Type in CheckedQuestionType]: Checker<CheckerSettingsByType[Type]>;
};
