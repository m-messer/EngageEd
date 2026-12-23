import { vi } from "vitest";

// Fixtures for the F5 question specs, free of the router and Vuetify so API specs stay light.

export type Mocked = ReturnType<typeof vi.fn>;
export type MockedAxios = { get: Mocked, post: Mocked, put: Mocked, patch: Mocked, delete: Mocked };

export const week3 = {
	id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	title: "Week 3 quiz",
	createdAt: "2026-11-01T09:00:00.000Z",
	updatedAt: "2026-11-10T09:00:00.000Z",
};

export const week2 = {
	id: "6fa459ea-ee8a-4ca4-894e-db77e160355e",
	title: "Week 2 quiz",
	createdAt: "2026-10-20T09:00:00.000Z",
	updatedAt: "2026-10-25T09:00:00.000Z",
};

/** Valid v4 UUIDs, for question and option ids. */
export function uuid(n: number): string {
	const hex = n.toString(16).padStart(12, "0");
	return `00000000-0000-4000-8000-${hex}`;
}

export interface McqFixture {
	id: string
	collectionId: string
	type: "io.github.m-messer.engageed.mcq"
	position: number
	prompt: string
	explanation: string
	revealOnClose: boolean
	hasResponses: boolean
	inUse: boolean
	createdAt: string
	updatedAt: string
	content: { allowMultiple: boolean, options: { id: string, text: string, correct: boolean }[] }
}

/** A stored multiple-choice question: `n` is its number (position + 1) and seeds its ids. */
/**
 * What a test may override. Content written before `allowMultiple` existed
 * leaves it out, and gets single choice, as the stored schema defaults it.
 */
export type McqFixtureOverrides = Partial<Omit<McqFixture, "content">> & {
	content?: Omit<McqFixture["content"], "allowMultiple"> & { allowMultiple?: boolean }
}

export function mcqQuestion(n: number, { content, ...overrides }: McqFixtureOverrides = {}): McqFixture {
	return {
		id: uuid(1000 + n),
		collectionId: week3.id,
		type: "io.github.m-messer.engageed.mcq",
		position: n - 1,
		prompt: `Question text ${n}`,
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-11-12T09:00:00.000Z",
		updatedAt: "2026-11-12T09:00:00.000Z",
		content: {
			allowMultiple: false,
			options: [
				{ id: uuid(2000 + n * 10 + 1), text: `Right ${n}`, correct: true },
				{ id: uuid(2000 + n * 10 + 2), text: `Wrong ${n}`, correct: false },
			],
		},
		...overrides,
		...(content && { content: { allowMultiple: false, ...content } }),
	};
}

export interface MathsExpressionFixture extends Omit<McqFixture, "type" | "content"> {
	type: "io.github.m-messer.engageed.maths-expression"
	content: { acceptedAnswers: string[], maxGroups: number }
}

/**
 * A stored maths expression question (F12): `n` is its number (position + 1)
 * and seeds its id. It accepts `2x` and `x+x` and shows 10 answer groups
 * unless told otherwise.
 */
export function mathsExpressionQuestion(
	n: number,
	{ content, ...overrides }: Partial<Omit<MathsExpressionFixture, "content">> & { content?: Partial<MathsExpressionFixture["content"]> } = {},
): MathsExpressionFixture {
	return {
		id: uuid(1000 + n),
		collectionId: week3.id,
		type: "io.github.m-messer.engageed.maths-expression",
		position: n - 1,
		prompt: `Maths question ${n}`,
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-11-12T09:00:00.000Z",
		updatedAt: "2026-11-12T09:00:00.000Z",
		...overrides,
		content: { acceptedAnswers: ["2x", "x+x"], maxGroups: 10, ...content },
	};
}

export interface StackFixture extends Omit<McqFixture, "type" | "content"> {
	type: "io.github.m-messer.engageed.stack"
	content: { teacherAnswer: string, answerTest: "AlgEquiv" | "EqualComAss" | "FacForm" | "Expanded", maxGroups: number }
}

/**
 * A stored STACK question (F12): `n` is its number (position + 1) and seeds
 * its id. Its teacher answer is `2x+1` under algebraic equivalence, and it
 * shows 10 answer groups, unless told otherwise.
 */
export function stackQuestion(
	n: number,
	{ content, ...overrides }: Partial<Omit<StackFixture, "content">> & { content?: Partial<StackFixture["content"]> } = {},
): StackFixture {
	return {
		id: uuid(1000 + n),
		collectionId: week3.id,
		type: "io.github.m-messer.engageed.stack",
		position: n - 1,
		prompt: `STACK question ${n}`,
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-11-12T09:00:00.000Z",
		updatedAt: "2026-11-12T09:00:00.000Z",
		...overrides,
		content: { teacherAnswer: "2x+1", answerTest: "AlgEquiv", maxGroups: 10, ...content },
	};
}
