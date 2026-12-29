export const RATING_TYPE = "org.example.rating";

export const content = { minimum: 1, maximum: 5, minimumLabel: "Never", maximumLabel: "Always" };

const QUESTION_ID = "00000000-0000-4000-8000-000000000001";

/** A question as a student sees it. */
export function studentQuestion(changes: Partial<typeof content> = {}) {
	return { id: QUESTION_ID, type: RATING_TYPE, prompt: "How often do you revise?", content: { ...content, ...changes } };
}

/** The same question as its instructor sees it. */
export function storedQuestion(changes: Partial<typeof content> = {}) {
	return {
		...studentQuestion(changes),
		collectionId: "00000000-0000-4000-8000-000000000002",
		position: 0,
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-12-26T09:00:00.000Z",
		updatedAt: "2026-12-26T09:00:00.000Z",
	};
}

/** The results of the question, with a count for each value from the lowest. */
export function resultsOf(counts: readonly number[], mean: number | null) {
	return {
		sessionId: "00000000-0000-4000-8000-000000000003",
		questionId: QUESTION_ID,
		version: 1,
		responseCount: counts.reduce((total, count) => total + count, 0),
		type: RATING_TYPE,
		values: counts.map((count, index) => ({ value: content.minimum + index, count })),
		mean,
	};
}
