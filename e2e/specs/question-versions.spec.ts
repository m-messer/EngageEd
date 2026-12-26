import { joinPath, questionListResponseSchema, questionResultsResponseSchema, type Session, sessionResponseSchema } from "@engageed/shared";
import { type McqQuestion, type McqResults, mcqQuestionSchema, mcqResultsSchema } from "@engageed/plugin-mcq";
import type { APIRequestContext, Browser, BrowserContext, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F10 "question versions" end to end (criteria 4, 5, 7 and 9): Alice runs a
// session in which a student answers, ends it, and edits the answered
// question, which stays editable. The next session shows the student the new
// text, while the first session's results keep the old options. Mid-session,
// a question opened and closed with nobody answering is edited, the session
// page says "Reopen to show the edited version", and reopening shows the
// student the edit. Finally a used question is deleted and leaves the list.
// Every page reached passes axe.
//
// The web app has no way to reach an ended session's results, so the first
// session's results are read through the API with Alice's request context.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
const SESSION_PATH = /^\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const REOPEN_SHOWS_EDIT = "Reopen to show the edited version";
const SHOWS_NEXT_SESSION = "Edited: shows from the next session";
/** The worker and the results read are not instant: give a count time to arrive. */
const TALLY = { timeout: 20_000 };

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));
const sendButton = (page: Page) => page.getByRole("button", { name: /^Send answer$/ });
const promptField = (page: Page) => page.getByRole("textbox", { name: "Question", exact: true });
const optionField = (page: Page, n: number) => page.getByRole("textbox", { name: `Option ${n}`, exact: true });
const removeButton = (page: Page, n: number) => page.getByRole("button", { name: `Remove option ${n}`, exact: true });

/** The "Open" button of the nth question on the session page, named for it by number or prompt. */
const openButton = (page: Page, n: number, prompt: string) =>
	page.getByRole("button", { name: new RegExp(`^Open\\b.*(question ${n}\\b|${prompt.replace(/[?+.]/g, "\\$&")})`, "i") });

/** The list item of the question with this prompt on the session page. */
const sessionItem = (page: Page, prompt: string) => page.getByRole("listitem").filter({ hasText: prompt });

/** One question's card in the collection page's list, found by its "Question n" heading. */
const questionCard = (page: Page, n: number) =>
	page.getByRole("listitem").filter({ has: page.getByRole("heading", { level: 3, name: `Question ${n}`, exact: true }) });

/** The collection's questions, every one multiple choice here. */
async function storedQuestions(request: APIRequestContext, collectionId: string): Promise<McqQuestion[]> {
	const response = await request.get(`/api/collections/${collectionId}/questions`);
	expect(response.status()).toBe(200);
	return questionListResponseSchema.parse(await response.json()).questions.map((question) => mcqQuestionSchema.parse(question));
}

async function storedSession(request: APIRequestContext, sessionId: string): Promise<Session> {
	const response = await request.get(`/api/sessions/${sessionId}`);
	expect(response.status()).toBe(200);
	return sessionResponseSchema.parse(await response.json()).session;
}

/** A multiple-choice question's results. */
async function results(request: APIRequestContext, sessionId: string, questionId: string): Promise<McqResults> {
	const response = await request.get(`/api/sessions/${sessionId}/questions/${questionId}/results`);
	expect(response.status(), await response.text()).toBe(200);
	return mcqResultsSchema.parse(questionResultsResponseSchema.parse(await response.json()).results);
}

/** Each option's id with its count, in display order. */
async function optionCounts(request: APIRequestContext, sessionId: string, questionId: string) {
	const tally = await results(request, sessionId, questionId);
	return tally.options.map((option) => ({ optionId: option.optionId, count: option.count }));
}

/** Opens a collection page and waits for its question list to load. */
async function openCollection(page: Page, collectionId: string, title: string) {
	await page.goto(`/collections/${collectionId}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText("Loading the questions…")).toHaveCount(0);
}

/** Starts a session from the collection page and returns it once its page has loaded. */
async function startFromCollection(page: Page, request: APIRequestContext, collectionId: string, title: string): Promise<Session> {
	await openCollection(page, collectionId, title);
	await page.getByRole("button", { name: "Start session" }).click();
	await expect(page).toHaveURL((url) => SESSION_PATH.test(url.pathname));
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const sessionId = SESSION_PATH.exec(new URL(page.url()).pathname)?.[1] ?? "";
	return storedSession(request, sessionId);
}

/** Ends the session from its page, confirming in the dialog. */
async function endFromSessionPage(page: Page) {
	await page.getByRole("button", { name: "End session" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await dialog.getByRole("button", { name: "End session" }).click();
	await expect(page.getByText("This session has ended.")).toBeVisible();
}

/** A student's phone, never signed in, joined to the session by its link. */
async function joinOnPhone(browser: Browser, session: Session, name: string): Promise<{ context: BrowserContext, student: Page }> {
	const context = await browser.newContext({ viewport: PHONE });
	const student = await context.newPage();
	await student.goto(joinPath(session.joinCode));
	await nameField(student).fill(name);
	await nameField(student).press("Enter");
	await expect(youreIn(student, name)).toBeVisible();
	return { context, student };
}

test("an answered question stays editable, the next session shows the edit and past results keep the old version", async ({ alice, browser }, testInfo) => {
	// Two sessions, two phones and four edits: longer than the default 30 seconds.
	test.setTimeout(120_000);
	const { page, request } = alice;
	const title = uniqueTitle(testInfo, "Versions");
	const collection = await alice.createCollection(title);
	const planets = mcqQuestionSchema.parse(await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"])));
	const colours = await alice.createQuestion(collection.id, mcq("Pick a colour", ["Red", "Green"]));
	const [jupiterId, marsId] = planets.content.options.map((option) => option.id);

	// Session 1: the student answers Mars.
	const first = await startFromCollection(page, request, collection.id, title);
	await openButton(page, 1, planets.prompt).click();
	await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
	await expectAccessible(page);
	const firstPhone = await joinOnPhone(browser, first, "Sam Student");
	try {
		const { student } = firstPhone;
		await expect(student.getByText(planets.prompt)).toBeVisible();
		await student.getByRole("radio", { name: "Mars" }).check();
		await sendButton(student).click();
		await expect(student.getByText(SENT)).toBeVisible();
		await expectAccessible(student);
	} finally {
		await firstPhone.context.close();
	}
	await expect
		.poll(async () => optionCounts(request, first.id, planets.id), TALLY)
		.toEqual([{ optionId: jupiterId, count: 0 }, { optionId: marsId, count: 1 }]);
	await endFromSessionPage(page);
	await expectAccessible(page);

	// The answered question is not locked: Edit is a link to the editor, and Delete is available.
	await openCollection(page, collection.id, title);
	const planetsCard = questionCard(page, 1);
	await expect(planetsCard.getByText(planets.prompt)).toBeVisible();
	await expect(planetsCard.getByText(/can no longer be edited/i)).toHaveCount(0);
	await expect(planetsCard.getByRole("button", { name: "Delete question 1" })).toBeEnabled();
	await expectAccessible(page);
	await planetsCard.getByRole("link", { name: "Edit question 1" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/${planets.id}`);
	await expect(promptField(page)).toHaveValue(planets.prompt);
	await expectAccessible(page);

	// Edit it: a new prompt, and Mars replaced by Saturn.
	await promptField(page).fill("Which planet is largest of all?");
	await page.getByRole("button", { name: "Add option" }).click();
	await optionField(page, 3).fill("Saturn");
	await removeButton(page, 2).click();
	await expect(optionField(page, 3)).toHaveCount(0);
	await expect(optionField(page, 2)).toHaveValue("Saturn");
	await page.getByRole("button", { name: "Save changes" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 1 saved.");
	await expect(planetsCard.getByText("Which planet is largest of all?")).toBeVisible();
	await expectAccessible(page);
	const edited = (await storedQuestions(request, collection.id)).find((question) => question.id === planets.id);
	expect(edited?.content.options.map((option) => option.text)).toEqual(["Jupiter", "Saturn"]);
	const saturnId = edited?.content.options[1].id;
	expect(saturnId).not.toBe(marsId);

	// Session 1's results still count Mars, the option its student saw.
	expect(await optionCounts(request, first.id, planets.id)).toEqual([{ optionId: jupiterId, count: 0 }, { optionId: marsId, count: 1 }]);

	// Session 2 shows the edited question.
	const second = await startFromCollection(page, request, collection.id, title);
	expect(second.id).not.toBe(first.id);
	await expectAccessible(page);
	const secondPhone = await joinOnPhone(browser, second, "Sam Student");
	try {
		const { student } = secondPhone;
		await openButton(page, 1, "Which planet is largest of all?").click();
		await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
		await expect(student.getByText("Which planet is largest of all?")).toBeVisible();
		await expect(student.getByRole("radio", { name: "Saturn" })).toBeVisible();
		await expect(student.getByRole("radio", { name: "Mars" })).toHaveCount(0);
		await expectAccessible(student);
		expect(await optionCounts(request, second.id, planets.id)).toEqual([{ optionId: jupiterId, count: 0 }, { optionId: saturnId, count: 0 }]);
		expect(await optionCounts(request, first.id, planets.id)).toEqual([{ optionId: jupiterId, count: 0 }, { optionId: marsId, count: 1 }]);

		// While it is on screen, the collection page locks it and says how to unlock it.
		const sessionPage = page.url();
		await openCollection(page, collection.id, title);
		await expect(planetsCard).toContainText(/live session/i);
		await expect(planetsCard.getByRole("link", { name: "Edit question 1" })).toHaveCount(0);
		await expectAccessible(page);
		await page.goto(sessionPage);
		await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();

		// Open question 2 and close it with nobody answering, clear it off screen so it unlocks, then edit it.
		await openButton(page, 2, colours.prompt).click();
		await expect(student.getByText(colours.prompt)).toBeVisible();
		await page.getByRole("button", { name: "Close question" }).click();
		await expect(page.getByRole("button", { name: "Close question" })).toHaveCount(0);
		await page.getByRole("button", { name: "Clear question" }).click();
		await expect(page.getByRole("button", { name: "Clear question" })).toHaveCount(0);
		await openCollection(page, collection.id, title);
		await questionCard(page, 2).getByRole("link", { name: "Edit question 2" }).click();
		await expect(promptField(page)).toHaveValue(colours.prompt);
		await promptField(page).fill("Pick a primary colour");
		await page.getByRole("button", { name: "Save changes" }).click();
		await expect(page.getByRole("status")).toHaveText("Question 2 saved.");

		// The session page says a reopen shows the edit, in text tied to the Open button.
		await page.goto(sessionPage);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		const reopen = openButton(page, 2, "Pick a primary colour");
		await expect(sessionItem(page, "Pick a primary colour").getByText(REOPEN_SHOWS_EDIT)).toBeVisible();
		await expect(reopen).toHaveAccessibleDescription(new RegExp(REOPEN_SHOWS_EDIT));
		await expect(page.getByText(SHOWS_NEXT_SESSION)).toHaveCount(0);
		await expectAccessible(page);

		// Reopening shows the student the edit, and the note goes.
		await reopen.click();
		await expect(student.getByText("Pick a primary colour")).toBeVisible();
		await expectAccessible(student);
		await page.getByRole("button", { name: "Close question" }).click();
		await expect(page.getByText(REOPEN_SHOWS_EDIT)).toHaveCount(0);
	} finally {
		await secondPhone.context.close();
	}

	// Deleting a used question: the confirmation says past results are kept, and it leaves the list.
	await endFromSessionPage(page);
	await openCollection(page, collection.id, title);
	const deleteUsed = questionCard(page, 1).getByRole("button", { name: "Delete question 1" });
	await expect(deleteUsed).toBeEnabled();
	await deleteUsed.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText(/results/i);
	await expect(dialog).toContainText(/\b(kept|keeps|keep)\b/i);
	await expectAccessible(page);
	await dialog.getByRole("button", { name: "Delete", exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(page.getByRole("status")).toHaveText("Deleted question 1.");
	await expect(page.getByText("Which planet is largest of all?")).toHaveCount(0);
	await expect(questionCard(page, 1)).toContainText("Pick a primary colour");
	await expect(questionCard(page, 2)).toHaveCount(0);
	await expectAccessible(page);
	expect((await storedQuestions(request, collection.id)).map((question) => question.id)).toEqual([colours.id]);
	expect(await optionCounts(request, first.id, planets.id)).toEqual([{ optionId: jupiterId, count: 0 }, { optionId: marsId, count: 1 }]);
});

// Finding 1 of the F10 review: the session page drew results against the
// question as it is now. Here the answered question is edited while closed in
// a live session (an ended session's page shows no results to select), and
// reopening it on that session's page, reached by its URL, shows the prompt
// and options its student answered, with the removed option's count.
test("a session's page shows its results against the question as that session showed it, after an edit", async ({ alice, browser }, testInfo) => {
	test.setTimeout(90_000);
	const { page, request } = alice;
	const title = uniqueTitle(testInfo, "Pinned results");
	const collection = await alice.createCollection(title);
	const planets = mcqQuestionSchema.parse(await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"])));
	const [jupiterId, marsId] = planets.content.options.map((option) => option.id);

	// The student answers Mars, and the question is closed.
	const session = await startFromCollection(page, request, collection.id, title);
	await openButton(page, 1, planets.prompt).click();
	await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
	const phone = await joinOnPhone(browser, session, "Sam Student");
	try {
		const { student } = phone;
		await expect(student.getByText(planets.prompt)).toBeVisible();
		await student.getByRole("radio", { name: "Mars" }).check();
		await sendButton(student).click();
		await expect(student.getByText(SENT)).toBeVisible();
	} finally {
		await phone.context.close();
	}
	await expect
		.poll(async () => optionCounts(request, session.id, planets.id), TALLY)
		.toEqual([{ optionId: jupiterId, count: 0 }, { optionId: marsId, count: 1 }]);
	await page.getByRole("button", { name: "Close question" }).click();
	await expect(page.getByRole("button", { name: "Close question" })).toHaveCount(0);
	// A closed question stays on screen and locked (ADR-011): clear it so it can be edited.
	await page.getByRole("button", { name: "Clear question" }).click();
	await expect(page.getByRole("button", { name: "Clear question" })).toHaveCount(0);

	// Edit it: a new prompt, and Mars replaced by Saturn.
	const edit = await request.put(`/api/collections/${collection.id}/questions/${planets.id}`, {
		data: {
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Which planet is largest of all?",
			content: { options: [{ id: jupiterId, text: "Jupiter", correct: true }, { text: "Saturn", correct: false }] },
		},
	});
	expect(edit.status(), await edit.text()).toBe(200);

	// The session's page lists the question as it is now, and says the edit waits for the next session.
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(sessionItem(page, "Which planet is largest of all?").getByText(SHOWS_NEXT_SESSION)).toBeVisible();

	// Its results, shown on reopening, are drawn against the version the student answered.
	await openButton(page, 1, "Which planet is largest of all?").click();
	await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
	const resultsRegion = page.getByRole("region", { name: "Results" });
	await expect(resultsRegion.getByText("Which planet is largest?", { exact: true })).toBeVisible();
	await expect(resultsRegion.getByRole("progressbar", { name: /Mars.*1 \(100%\)/ })).toBeVisible(TALLY);
	await expect(resultsRegion.getByText("Saturn")).toHaveCount(0);
	await expect(resultsRegion.getByText("Which planet is largest of all?")).toHaveCount(0);
	await expectAccessible(page);

	await endFromSessionPage(page);
});
