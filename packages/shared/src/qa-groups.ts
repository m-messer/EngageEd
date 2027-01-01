import { normaliseText } from "./normalise.js";
import type { QaQuestion } from "./qa.js";

/*
 * Grouping audience questions (F18), kept apart from the rest of the Q&A
 * contract and out of the package's main entry, as `@engageed/shared/qa-groups`:
 * the web build keeps whatever its page reaches through a static import in
 * the first load, and only the instructor's lazily loaded pages group
 * questions, while the session and its state need the Q&A schemas at boot.
 */

/** How audience questions are compared when grouped: case, spacing and final marks ignored, accents kept. */
const QA_NORMALISATION = { caseSensitive: false, ignoreAccents: false, dropFinalMarks: true };

/** Questions that normalise to the same text, as one line of the instructor's list. */
export interface QaQuestionGroup {
	/** Its most common spelling, the first asked of those on a tie. */
	text: string;
	count: number;
	/** The grouped questions' ids, oldest first. */
	ids: string[];
	/** When the first of them was asked. */
	firstAskedAt: string;
}

function byAskedAt(left: QaQuestion, right: QaQuestion): number {
	if (left.askedAt !== right.askedAt) {
		return left.askedAt < right.askedAt ? -1 : 1;
	}
	if (left.id !== right.id) {
		return left.id < right.id ? -1 : 1;
	}
	return 0;
}

function mostCommonSpelling(questions: readonly QaQuestion[]): string {
	const counts = new Map<string, number>();
	for (const question of questions) {
		counts.set(question.text, (counts.get(question.text) ?? 0) + 1);
	}
	let best = questions[0].text;
	for (const question of questions) {
		if ((counts.get(question.text) ?? 0) > (counts.get(best) ?? 0)) {
			best = question.text;
		}
	}
	return best;
}

/**
 * Groups audience questions that differ only in case, spacing and final
 * full stops, exclamation and question marks: the most asked first, then the
 * group first asked earliest. Pure, so every page groups alike.
 */
export function groupQaQuestions(questions: readonly QaQuestion[]): QaQuestionGroup[] {
	const byText = new Map<string, QaQuestion[]>();
	for (const question of [...questions].sort(byAskedAt)) {
		const key = normaliseText(question.text, QA_NORMALISATION);
		const members = byText.get(key);
		if (members === undefined) {
			byText.set(key, [question]);
		} else {
			members.push(question);
		}
	}
	const groups = [...byText.values()].map((members) => ({
		text: mostCommonSpelling(members),
		count: members.length,
		ids: members.map((member) => member.id),
		firstAskedAt: members[0].askedAt,
	}));
	return groups.sort((left, right) => {
		if (left.count !== right.count) {
			return right.count - left.count;
		}
		if (left.firstAskedAt !== right.firstAskedAt) {
			return left.firstAskedAt < right.firstAskedAt ? -1 : 1;
		}
		return left.ids[0] < right.ids[0] ? -1 : 1;
	});
}
