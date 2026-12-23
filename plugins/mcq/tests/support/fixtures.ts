/** A valid v4 UUID, for question and option ids. */
export function uuid(number: number): string {
	const hex = number.toString(16).padStart(12, "0");
	return `00000000-0000-4000-8000-${hex}`;
}

/** A stored multiple-choice question: `number` is its number (position + 1) and seeds its ids. */
export function mcqQuestion(number: number, overrides: { content?: { allowMultiple?: boolean; options: { id: string; text: string; correct: boolean }[] } } = {}) {
	return {
		id: uuid(1000 + number),
		collectionId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
		type: "io.github.m-messer.engageed.mcq" as const,
		position: number - 1,
		prompt: `Question text ${number}`,
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-11-12T09:00:00.000Z",
		updatedAt: "2026-11-12T09:00:00.000Z",
		content: {
			allowMultiple: false,
			options: [
				{ id: uuid(2000 + number * 10 + 1), text: `Right ${number}`, correct: true },
				{ id: uuid(2000 + number * 10 + 2), text: `Wrong ${number}`, correct: false },
			],
			...overrides.content,
		},
	};
}
