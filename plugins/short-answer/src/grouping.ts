import { type FeedbackVerdict, MAX_ANSWER_GROUPS } from "@engageed/plugin-sdk";
import { collapseWhitespace, normaliseShortAnswer } from "./normalise.js";
import {
	SHORT_ANSWER_TYPE,
	type ShortAnswerAnswer,
	type ShortAnswerContent,
	type ShortAnswerFeedback,
	type ShortAnswerGroup,
} from "./schemas.js";

/** The answers beside whatever else core stores for each, which the summariser ignores. */
export interface ShortAnswerEntry {
	answer: Pick<ShortAnswerAnswer, "text">;
}

/** Groups of answers that match, largest first, and the answers beyond the groups held. */
export interface ShortAnswerSummary {
	groups: ShortAnswerGroup[];
	otherCount: number;
}

/**
 * Order by UTF-16 code unit, which is how JavaScript compares strings, not by
 * the locale's rules, so every process breaks a tie the same way. It differs
 * from code-point order only for characters outside the Basic Multilingual
 * Plane, which sort by their surrogates.
 */
function compareByUtf16Order(first: string, second: string): number {
	if (first === second) {
		return 0;
	}
	return first < second ? -1 : 1;
}

/** The normalised texts the question accepts. */
function acceptedTexts(content: ShortAnswerContent): Set<string> {
	return new Set(content.acceptedAnswers.map((accepted) => normaliseShortAnswer(accepted, content)));
}

/**
 * The spelling that most answers of a group used. A tie goes to a spelling
 * the instructor gave as an accepted answer, then to UTF-16 order.
 */
function mostCommonSpelling(spellings: Map<string, number>, instructorSpellings: ReadonlySet<string>): string {
	let best = "";
	let bestCount = 0;
	for (const [spelling, count] of spellings) {
		if (count > bestCount) {
			best = spelling;
			bestCount = count;
			continue;
		}
		if (count < bestCount) {
			continue;
		}
		const spellingIsTheirs = instructorSpellings.has(spelling);
		const bestIsTheirs = instructorSpellings.has(best);
		if (spellingIsTheirs !== bestIsTheirs ? spellingIsTheirs : compareByUtf16Order(spelling, best) < 0) {
			best = spelling;
		}
	}
	return best;
}

/**
 * Groups typed answers by their normalised text (F16). Pure, so the worker's
 * push and the API's read agree. Each group is labelled with its most common
 * spelling, and is correct when it matches an accepted answer. Only the
 * largest `MAX_ANSWER_GROUPS` are held; the answers in the rest are counted
 * as `otherCount`. Stored checks are ignored, as there is no checker.
 */
export function summariseShortAnswer(content: ShortAnswerContent, entries: readonly ShortAnswerEntry[]): ShortAnswerSummary {
	const spellingsByText = new Map<string, Map<string, number>>();
	for (const { answer } of entries) {
		const text = normaliseShortAnswer(answer.text, content);
		const spelling = collapseWhitespace(answer.text);
		const spellings = spellingsByText.get(text) ?? new Map<string, number>();
		spellings.set(spelling, (spellings.get(spelling) ?? 0) + 1);
		spellingsByText.set(text, spellings);
	}
	const accepted = acceptedTexts(content);
	const instructorSpellings = new Set(content.acceptedAnswers.map(collapseWhitespace));
	const groups: ShortAnswerGroup[] = [...spellingsByText].map(([text, spellings]) => ({
		text: mostCommonSpelling(spellings, instructorSpellings),
		count: [...spellings.values()].reduce((total, count) => total + count, 0),
		correct: accepted.has(text),
	}));
	groups.sort((first, second) => second.count - first.count || compareByUtf16Order(first.text, second.text));
	const held = groups.slice(0, MAX_ANSWER_GROUPS);
	const otherCount = groups.slice(MAX_ANSWER_GROUPS).reduce((total, group) => total + group.count, 0);
	return { groups: held, otherCount };
}

function shortAnswerVerdict(content: ShortAnswerContent, answer: Pick<ShortAnswerAnswer, "text"> | null): FeedbackVerdict {
	if (answer === null) {
		return "unanswered";
	}
	if (content.acceptedAnswers.length === 0) {
		return "ungraded";
	}
	return acceptedTexts(content).has(normaliseShortAnswer(answer.text, content)) ? "correct" : "incorrect";
}

/** The verdict on one student's answer, and the accepted answers as stored. */
export function feedbackForShortAnswer(
	content: ShortAnswerContent,
	answer: Pick<ShortAnswerAnswer, "text"> | null,
): Omit<ShortAnswerFeedback, "explanation"> {
	return {
		type: SHORT_ANSWER_TYPE,
		verdict: shortAnswerVerdict(content, answer),
		acceptedAnswers: content.acceptedAnswers,
	};
}
