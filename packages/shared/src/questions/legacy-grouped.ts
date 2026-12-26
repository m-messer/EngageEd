/*
 * A private copy of the maths kit, kept only so that the unions in index.ts,
 * which retire in the next slice, and the participant schemas still parse the
 * maths types. The package does not export any of it: the kit is
 * `@engageed/plugin-sdk/maths`, which depends on this package, so this
 * package cannot import it. Delete this file with the unions.
 */

import { z } from "zod";
import { hasBidiControls, hasControlCharacters, hasVisibleCharacter } from "../text.js";
import { MAX_ANSWER_GROUPS, type AnswerEvaluation, type AnswerGroup, type ResponseEntry } from "./evaluation.js";
import type { FeedbackVerdict } from "./base.js";

/**
 * What the question types with a maths checker share: LaTeX as the maths
 * input sends it, how many answer groups the results show, and the shape of
 * grouped results and of their feedback (ADR-013).
 */

/** The longest LaTeX a student's answer or an instructor's accepted answer may be. */
export const MATHS_LATEX_MAX_LENGTH = 500;

/** How many answer groups the results panel shows when the instructor has not said. */
export const DEFAULT_MAX_GROUPS = 10;

/**
 * LaTeX from the maths input: trimmed, with something visible in it, at most
 * `MATHS_LATEX_MAX_LENGTH` characters and no control or text-direction
 * characters. It is maths, never Markdown, and is rendered only by
 * `MathsLatex` (ADR-005).
 */
export function mathsLatex(messages: { required: string; tooLong: string }) {
	return z
		.string({ error: messages.required })
		.trim()
		.min(1, messages.required)
		.max(MATHS_LATEX_MAX_LENGTH, messages.tooLong)
		.refine((latex) => hasVisibleCharacter(latex), messages.required)
		.refine((latex) => !hasControlCharacters(latex), "The maths cannot contain control characters.")
		.refine((latex) => !hasBidiControls(latex), "The maths cannot contain text-direction control characters.");
}

/** A student's answer as LaTeX. */
export const mathsLatexSchema = mathsLatex({
	required: "You must enter an answer.",
	tooLong: `The answer must be at most ${MATHS_LATEX_MAX_LENGTH} characters long.`,
});

const MAX_GROUPS_MESSAGE = `The number of answer groups to show must be a whole number from 1 to ${MAX_ANSWER_GROUPS}.`;

/**
 * How many answer groups the results panel shows at first; the rest fold
 * into "Other". The instructor can change it live in the panel, which does
 * not store it or check anything again.
 */
export const maxGroupsSchema = z
	.number({ error: MAX_GROUPS_MESSAGE })
	.int(MAX_GROUPS_MESSAGE)
	.min(1, MAX_GROUPS_MESSAGE)
	.max(MAX_ANSWER_GROUPS, MAX_GROUPS_MESSAGE);

/** One group in the results: its maths, how many answers are in it and whether it is correct. */
export const groupedResultSchema = z.object({
	id: z.uuid(),
	latex: z.string(),
	count: z.number().int().min(0),
	correct: z.boolean(),
});

export type GroupedResult = z.infer<typeof groupedResultSchema>;

/**
 * The tally of a type with grouped answers, beside `resultsBaseShape` and
 * `type`. Every answer counts in exactly one of: a group, `otherCount`
 * (checked, but beyond the cap of groups), `checkingCount` (not checked
 * yet) or `uncheckedCount` (the check failed: "could not check").
 */
export const groupedResultsShape = {
	/** Every group, the most answers first; groups with the same count in the order they were made. */
	groups: z.array(groupedResultSchema).max(MAX_ANSWER_GROUPS),
	otherCount: z.number().int().min(0),
	checkingCount: z.number().int().min(0),
	uncheckedCount: z.number().int().min(0),
} as const;

/**
 * The feedback of a type with grouped answers, beside `feedbackBaseShape`
 * and `type`.
 */
export const groupedFeedbackShape = {
	/** The right answer as LaTeX, shown as maths: every accepted answer, or the teacher answer alone. */
	acceptedAnswers: z.array(z.string()),
	/** True when the student's answer could not be checked; the verdict is then `ungraded`. */
	checkFailed: z.boolean(),
} as const;

/** What every grouped type's summary holds besides its `type`. */
export type GroupedSummary = {
	groups: z.infer<typeof groupedResultSchema>[];
	otherCount: number;
	checkingCount: number;
	uncheckedCount: number;
};

/**
 * Tallies answers from their stored checks (ADR-013): each answer counts in
 * exactly one of its group, Other, checking or could not check, and every
 * group given is listed, by count, highest first, then by position.
 */
export function summariseGrouped(entries: readonly ResponseEntry<unknown>[], groups: readonly AnswerGroup[]): GroupedSummary {
	const counts = new Map(groups.map((group) => [group.id, 0]));
	let otherCount = 0;
	let checkingCount = 0;
	let uncheckedCount = 0;
	for (const { evaluation } of entries) {
		if (evaluation === null) {
			checkingCount++;
		} else if (evaluation.status === "failed") {
			uncheckedCount++;
		} else {
			const { groupId } = evaluation;
			const count = groupId === null ? undefined : counts.get(groupId);
			if (groupId === null || count === undefined) {
				otherCount++;
			} else {
				counts.set(groupId, count + 1);
			}
		}
	}
	const listed = groups
		.map((group) => ({ group, count: counts.get(group.id) ?? 0 }))
		.sort((left, right) => right.count - left.count || left.group.position - right.group.position)
		// The maths results keep latex per group on the wire.
		.map(({ group, count }) => ({ id: group.id, latex: group.canonical, count, correct: group.correct }));
	return { groups: listed, otherCount, checkingCount, uncheckedCount };
}

/**
 * One student's verdict from their stored check (ADR-013): unanswered without
 * an answer, checking before the check lands, ungraded when it failed, and
 * otherwise correct or incorrect.
 */
export function groupedVerdict(
	answered: boolean,
	evaluation: AnswerEvaluation | null,
): { verdict: FeedbackVerdict; checkFailed: boolean } {
	if (!answered) {
		return { verdict: "unanswered", checkFailed: false };
	}
	if (evaluation === null) {
		return { verdict: "checking", checkFailed: false };
	}
	if (evaluation.status === "failed") {
		return { verdict: "ungraded", checkFailed: true };
	}
	return { verdict: evaluation.correct ? "correct" : "incorrect", checkFailed: false };
}
