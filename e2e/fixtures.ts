import AxeBuilder from "@axe-core/playwright";
import {
	type Collection,
	collectionResponseSchema,
	type CreateQuestionRequest,
	type Question,
	questionResponseSchema,
	type Session,
	sessionResponseSchema,
} from "@engageed/shared";
import { type APIRequestContext, test as base, type Browser, expect, type Page, type TestInfo } from "@playwright/test";
import { ALICE, BOB, type Instructor } from "./env.js";

export { expect };

/** The WCAG 2.2 AA rules axe checks (CLAUDE.md: student-facing views must meet 2.2 AA). */
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** Fails the test if axe finds a WCAG 2.2 AA violation on the page as it is now. */
export async function expectAccessible(page: Page): Promise<void> {
	const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
	expect(
		violations.map(({ id, help, nodes }) => ({ id, help, targets: nodes.map((node) => node.target.join(" ")) })),
	).toEqual([]);
}

let titleCounter = 0;

/** A collection title no other test, worker or earlier run uses. */
export function uniqueTitle(testInfo: TestInfo, label = "Collection"): string {
	titleCounter += 1;
	return `${label} w${testInfo.workerIndex}-${Date.now().toString(36)}-${titleCounter}`;
}

/** An instructor signed in in a browser context of their own. */
export interface SignedIn {
	page: Page;
	request: APIRequestContext;
	/** Creates a collection through the API; it is deleted again after the test. */
	createCollection(title: string): Promise<Collection>;
	/** Creates a question in one of this instructor's collections through the API. */
	createQuestion(collectionId: string, question: CreateQuestionRequest): Promise<Question>;
	/** Deletes a collection the test created some other way (through the UI) after the test. */
	deleteAfterTest(collectionId: string): void;
	/** Starts a session of one of this instructor's collections through the API (or returns its live one). */
	startSession(collectionId: string): Promise<Session>;
}

/** The request body for a two-option MCQ with the first option correct. */
export function mcq(prompt: string, options = ["Yes", "No"]): CreateQuestionRequest {
	return {
		type: "mcq",
		prompt,
		content: { options: options.map((text, index) => ({ text, correct: index === 0 })) },
	};
}

async function signedIn(
	browser: Browser,
	instructor: Instructor,
	use: (value: SignedIn) => Promise<void>,
): Promise<void> {
	const context = await browser.newContext({ storageState: instructor.storageState });
	const page = await context.newPage();
	const request = context.request;
	const created: string[] = [];

	await use({
		page,
		request,
		async createCollection(title) {
			const response = await request.post("/api/collections", { data: { title } });
			expect(response.status(), await response.text()).toBe(201);
			const { collection } = collectionResponseSchema.parse(await response.json());
			created.push(collection.id);
			return collection;
		},
		async createQuestion(collectionId, question) {
			const response = await request.post(`/api/collections/${collectionId}/questions`, { data: question });
			expect(response.status(), await response.text()).toBe(201);
			return questionResponseSchema.parse(await response.json()).question;
		},
		deleteAfterTest(collectionId) {
			created.push(collectionId);
		},
		async startSession(collectionId) {
			const response = await request.post(`/api/collections/${collectionId}/sessions`, { data: {} });
			expect([200, 201], await response.text()).toContain(response.status());
			return sessionResponseSchema.parse(await response.json()).session;
		},
	});

	/**
	 * Deletes a collection. A collection with a live session answers 409, so
	 * end that session first: starting a session of a collection that has a
	 * live one answers 200 with it (and creates nothing), which is how its id
	 * is found. Ended sessions are deleted with the collection.
	 */
	async function deleteCollection(id: string): Promise<number> {
		const first = (await request.delete(`/api/collections/${id}`, { data: {} })).status();
		if (first !== 409) {
			return first;
		}
		const live = await request.post(`/api/collections/${id}/sessions`, { data: {} });
		if (live.status() === 200) {
			const { session } = sessionResponseSchema.parse(await live.json());
			await request.post(`/api/sessions/${session.id}/end`, { data: {} });
		}
		return (await request.delete(`/api/collections/${id}`, { data: {} })).status();
	}

	// Leave the shared database as we found it. A collection the test already
	// deleted answers 404, which is fine. The API wants a JSON body on DELETE.
	// A live session is ended first (see deleteCollection). Try every one
	// before failing, so one bad answer leaks nothing else.
	try {
		const statuses: Record<string, number> = {};
		for (const id of created) {
			statuses[id] = await deleteCollection(id);
		}
		const failed = Object.entries(statuses).filter(([, status]) => status !== 204 && status !== 404);
		expect(failed, "collections that could not be deleted").toEqual([]);
	} finally {
		await context.close();
	}
}

export const test = base.extend<{ alice: SignedIn; bob: SignedIn }>({
	alice: async ({ browser }, use) => signedIn(browser, ALICE, use),
	bob: async ({ browser }, use) => signedIn(browser, BOB, use),
});
