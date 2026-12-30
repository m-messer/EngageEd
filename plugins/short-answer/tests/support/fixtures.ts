import { SHORT_ANSWER_TYPE } from "../../src/index.js";

/** The text a student could type to turn markup or maths into something else if it were rendered. */
export const HOSTILE_TEXTS = ["<img src=x onerror=alert(1)>", "$x$"];

export function uuid(number: number): string {
	return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
}

/** What a student is sent: the prompt and the length limit, never an accepted answer. */
export function studentQuestion(maxLength = 60) {
	return {
		id: uuid(1),
		type: SHORT_ANSWER_TYPE,
		prompt: "Name the gas plants take in.",
		content: { maxLength },
	};
}

/** A stored question as its instructor sees it. */
export function storedQuestion(content: Partial<{ acceptedAnswers: string[]; caseSensitive: boolean; ignoreAccents: boolean; maxGroups: number }> = {}) {
	return {
		id: uuid(1),
		type: SHORT_ANSWER_TYPE,
		prompt: "Name the gas plants take in.",
		explanation: "",
		position: 0,
		content: { acceptedAnswers: ["carbon dioxide"], caseSensitive: false, ignoreAccents: false, maxGroups: 10, ...content },
	};
}

export function answerOf(text: string) {
	return { type: SHORT_ANSWER_TYPE, text };
}

export function feedbackOf(verdict: string, acceptedAnswers: string[]) {
	return { type: SHORT_ANSWER_TYPE, verdict, explanation: "", acceptedAnswers };
}

export interface GroupFixture {
	text: string;
	count: number;
	correct: boolean;
}

export function resultsOf(groups: GroupFixture[], otherCount = 0) {
	const responseCount = groups.reduce((total, group) => total + group.count, 0) + otherCount;
	return { type: SHORT_ANSWER_TYPE, sessionId: uuid(900), questionId: uuid(1), version: 1, responseCount, groups, otherCount };
}
