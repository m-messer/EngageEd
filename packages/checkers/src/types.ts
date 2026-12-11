/**
 * The checker contract (ADR-012), version 1, frozen as part of plugin
 * contract v1 (ADR-015). A checker decides whether answers to a question
 * type are the same answer. Each answer is the type's own payload: a string
 * unless the type says otherwise, LaTeX for the maths types.
 */

/** One call to `check`: is the response the same answer as one of the references? */
export interface CheckRequest<Settings, Payload = string> {
	/** The type's accepted or teacher answers. */
	references: Payload[];
	/** The student's answer. */
	response: Payload;
	/** The question type's own settings, such as STACK's answer test. */
	settings: Settings;
}

/** What `check` answers. It carries no feedback text: that is the question type's business. */
export interface CheckResult {
	correct: boolean;
	/** The response as the backend read it back, in the type's own notation, when the backend gives one. */
	canonical?: string;
}

/**
 * What `preview` answers for an answer the backend can read: the answer as
 * the backend read it back, in the type's own notation (ADR-014). It is
 * never a verdict.
 */
export interface PreviewResult {
	reading: string;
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
	preview?(response: string, settings: Settings, signal: AbortSignal): Promise<PreviewResult>;
}

/**
 * A question type that has a checker: the type of an installed plugin with
 * a checker part (ADR-015). The contract does not list them.
 */
export type CheckedQuestionType = string;

/** The settings the maths expression checker takes: none beyond the references. */
export type MathsExpressionCheckSettings = Record<never, never>;

/**
 * The settings the STACK checker takes: the answer test the instructor
 * chose, by its STACK name. The STACK adapter refuses one it does not know.
 */
export interface StackCheckSettings {
	answerTest: string;
}
