import { type QuestionEnvelope as Question, questionListResponseSchema, type Session, sessionResponseSchema } from "@engageed/shared";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// Answer feedback, the instructor's side, end to end (criteria 10 and 11,
// ADR-011): Alice writes a question with a Markdown explanation in the
// editor, sees it previewed, and leaves "Reveal the answer when this question
// closes" unticked. In a live session she opens it, closes it (it stays on
// screen, "Closed"), reveals its answer ("Answer revealed", with "Hide
// answer"), hides it again, and clears it off students' screens. A second
// question with reveal-on-close ticked shows "Answer revealed" as soon as it
// closes. Every page and state reached passes axe. What the student sees is
// the next slice's spec.

const EXPLANATION_LABEL = "Explanation (optional)";
const EXPLANATION_PREVIEW = "Preview of the explanation";
const REVEAL_LABEL = "Reveal the answer when this question closes";
const EXPLANATION = "**Jupiter** is the largest: its radius is about $11$ times Earth's.";

const promptField = (page: Page) => page.getByRole("textbox", { name: "Question", exact: true });
const optionField = (page: Page, n: number) => page.getByRole("textbox", { name: `Option ${n}`, exact: true });
const correctBox = (page: Page, n: number) => page.getByRole("checkbox", { name: `Option ${n} is correct`, exact: true });
const explanationField = (page: Page) => page.getByRole("textbox", { name: EXPLANATION_LABEL, exact: true });
const revealBox = (page: Page) => page.getByRole("checkbox", { name: REVEAL_LABEL, exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** The list item of the question with this prompt on the session page. */
const sessionItem = (page: Page, prompt: string) => page.getByRole("listitem").filter({ hasText: prompt });

async function storedQuestions(request: APIRequestContext, collectionId: string): Promise<Question[]> {
	const response = await request.get(`/api/collections/${collectionId}/questions`);
	expect(response.status()).toBe(200);
	return questionListResponseSchema.parse(await response.json()).questions;
}

async function storedSession(request: APIRequestContext, sessionId: string): Promise<Session> {
	const response = await request.get(`/api/sessions/${sessionId}`);
	expect(response.status()).toBe(200);
	return sessionResponseSchema.parse(await response.json()).session;
}

/** Opens a collection page and waits for its question list to load. */
async function openCollection(page: Page, collectionId: string, title: string) {
	await page.goto(`/collections/${collectionId}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText("Loading the questions…")).toHaveCount(0);
}

test("Alice writes an explanation, then closes, reveals, hides and clears the question in a live session", async ({ alice }, testInfo) => {
	test.setTimeout(90_000);
	const { page, request } = alice;
	const title = uniqueTitle(testInfo, "Feedback");
	const collection = await alice.createCollection(title);

	// The editor: an explanation with a live preview, and reveal-on-close left unticked.
	await openCollection(page, collection.id, title);
	// With more than one question type, Add a question opens a menu of them.
	await page.getByRole("button", { name: "Add a question" }).click();
	await page.getByRole("link", { name: "Multiple choice", exact: true }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/new`);
	await expect(promptField(page)).toBeVisible();
	await expect(explanationField(page)).toHaveValue("");
	await expect(revealBox(page)).not.toBeChecked();
	await expectAccessible(page);

	await promptField(page).fill("Which planet is largest?");
	await optionField(page, 1).fill("Jupiter");
	await optionField(page, 2).fill("Mars");
	await correctBox(page, 1).check();
	await explanationField(page).fill(EXPLANATION);
	const preview = page.getByRole("group", { name: EXPLANATION_PREVIEW, exact: true });
	await expect(preview).toBeVisible();
	await expect(preview.locator("strong")).toHaveText("Jupiter");
	await expect(preview.locator(".katex").first()).toBeVisible();
	await expect(preview).not.toContainText("**");
	await expectAccessible(page);
	await button(page, "Add question").click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 1 added.");

	const [planets] = await storedQuestions(request, collection.id);
	expect(planets).toMatchObject({ prompt: "Which planet is largest?", explanation: EXPLANATION, revealOnClose: false });

	// Editing loads both fields back.
	await page.getByRole("link", { name: "Edit question 1" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/${planets.id}`);
	await expect(explanationField(page)).toHaveValue(EXPLANATION);
	await expect(revealBox(page)).not.toBeChecked();
	await expect(page.getByRole("group", { name: EXPLANATION_PREVIEW, exact: true }).locator("strong")).toHaveText("Jupiter");
	await expectAccessible(page);
	await page.getByRole("button", { name: "Cancel" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);

	// Open it in a live session.
	const session = await alice.startSession(collection.id);
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Open question 1" }).click();
	const item = sessionItem(page, planets.prompt);
	await expect(item).toContainText("Open now");
	await expect(button(page, "Close question")).toBeVisible();
	for (const name of ["Reveal answer", "Hide answer", "Clear question"]) {
		await expect(button(page, name)).toHaveCount(0);
	}
	await expectAccessible(page);

	// Close it: it stays on screen, closed, and its answer is not revealed.
	await button(page, "Close question").click();
	await expect(item.getByText("Closed", { exact: true })).toBeVisible();
	await expect(item).not.toContainText("Open now");
	await expect(item).not.toContainText("Answer revealed");
	await expect(button(page, "Close question")).toHaveCount(0);
	await expect(button(page, "Reveal answer")).toBeVisible();
	await expect(button(page, "Clear question")).toBeVisible();
	await expect(page.getByRole("button", { name: "Open question 1" }), "the closed question can be reopened").toBeVisible();
	expect(await storedSession(request, session.id)).toMatchObject({ currentQuestionId: planets.id, questionPhase: "closed", answerRevealed: false });
	await expectAccessible(page);

	// Reveal its answer.
	await button(page, "Reveal answer").click();
	await expect(item.getByText("Answer revealed", { exact: true })).toBeVisible();
	await expect(item.getByText("Closed", { exact: true })).toBeVisible();
	await expect(button(page, "Hide answer")).toBeVisible();
	await expect(button(page, "Reveal answer")).toHaveCount(0);
	expect(await storedSession(request, session.id)).toMatchObject({ questionPhase: "closed", answerRevealed: true });
	await expectAccessible(page);

	// Hide it again.
	await button(page, "Hide answer").click();
	await expect(button(page, "Reveal answer")).toBeVisible();
	await expect(item).not.toContainText("Answer revealed");
	await expect(item.getByText("Closed", { exact: true })).toBeVisible();
	expect(await storedSession(request, session.id)).toMatchObject({ questionPhase: "closed", answerRevealed: false });
	await expectAccessible(page);

	// Clear it off students' screens.
	await button(page, "Clear question").click();
	await expect(button(page, "Clear question")).toHaveCount(0);
	await expect(item).not.toContainText("Closed");
	await expect(item).not.toContainText("Open now");
	await expect(page.getByRole("button", { name: "Open question 1" })).toBeVisible();
	expect(await storedSession(request, session.id)).toMatchObject({ currentQuestionId: null, questionPhase: null, answerRevealed: false });
	await expectAccessible(page);
});

test("a question with reveal-on-close ticked shows its answer revealed as soon as it closes", async ({ alice }, testInfo) => {
	const { page, request } = alice;
	const title = uniqueTitle(testInfo, "Reveal on close");
	const collection = await alice.createCollection(title);
	const question = await alice.createQuestion(collection.id, mcq("Which is a noble gas?", ["Neon", "Nitrogen"]));

	// Tick the checkbox in the editor.
	await openCollection(page, collection.id, title);
	await page.getByRole("link", { name: "Edit question 1" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/${question.id}`);
	await expect(revealBox(page)).not.toBeChecked();
	await revealBox(page).check();
	await expectAccessible(page);
	await button(page, "Save changes").click();
	await expect(page.getByRole("status")).toHaveText("Question 1 saved.");
	expect((await storedQuestions(request, collection.id))[0]).toMatchObject({ revealOnClose: true, explanation: "" });

	const session = await alice.startSession(collection.id);
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Open question 1" }).click();
	await expect(button(page, "Close question")).toBeVisible();

	await button(page, "Close question").click();
	const item = sessionItem(page, question.prompt);
	await expect(item.getByText("Closed", { exact: true })).toBeVisible();
	await expect(item.getByText("Answer revealed", { exact: true })).toBeVisible();
	await expect(button(page, "Hide answer")).toBeVisible();
	await expect(button(page, "Reveal answer")).toHaveCount(0);
	expect(await storedSession(request, session.id)).toMatchObject({ questionPhase: "closed", answerRevealed: true });
	await expectAccessible(page);
});

test("a close and a reveal made in another browser show on the session page without reloading", async ({ alice, browser }, testInfo) => {
	const { page, request } = alice;
	const title = uniqueTitle(testInfo, "Feedback elsewhere");
	const collection = await alice.createCollection(title);
	const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));
	const session = await alice.startSession(collection.id);
	const opened = await request.put(`/api/sessions/${session.id}/current-question`, { data: { questionId: question.id } });
	expect(opened.status(), await opened.text()).toBe(200);

	// A second browser of the same instructor, at phone width.
	const follower = await browser.newContext({ storageState: await page.context().storageState(), viewport: { width: 360, height: 740 } });
	try {
		const other = await follower.newPage();
		let reloads = 0;
		await other.goto(`/sessions/${session.id}`);
		await expect(other.getByRole("heading", { level: 1, name: title })).toBeVisible();
		other.on("load", () => reloads++);
		const item = sessionItem(other, question.prompt);
		await expect(item).toContainText("Open now");

		await page.goto(`/sessions/${session.id}`);
		await button(page, "Close question").click();
		await expect(item.getByText("Closed", { exact: true })).toBeVisible();
		await expect(button(other, "Reveal answer")).toBeVisible();

		await button(page, "Reveal answer").click();
		await expect(item.getByText("Answer revealed", { exact: true })).toBeVisible();
		await expect(button(other, "Hide answer")).toBeVisible();
		await expectAccessible(other);
		expect(reloads, "the second browser never reloaded").toBe(0);
	} finally {
		await follower.close();
	}
});
