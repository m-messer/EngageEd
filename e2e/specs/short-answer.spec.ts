import { joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";

// F16 "short answers", end to end against the real stack (criteria 7 and 8).
// Alice authors a short answer question through the editor with the accepted
// answers Paris and Lyon, leaving "Case matters" off, starts a session and
// opens the question. A student on a phone, in a browser context of their
// own, joins and answers " paris. ". Alice's results show one group for it,
// one answer, marked "Accepted answer". She closes the question and reveals
// the answer: the student sees "Correct" and both accepted answers. Every
// page and state passes axe, the student's at 360px.
//
// A group is labelled by the most common spelling of its answers, trimmed and
// with its spaces collapsed, so the lone answer " paris. " labels its group
// "paris.", not "Paris". The accepted answers keep the instructor's spelling.
//
// A second test sends an answer of HTML and checks it shows as text.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
const PROMPT = "What is the capital of France?";
const SHORT_ANSWER = "Short answer";
const RESULTS_TIMEOUT = 30_000;

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));
const sendButton = (page: Page) => page.getByRole("button", { name: /^Send answer$/ });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

/** Checks a student's page fits 360px and passes axe. */
async function expectPhoneReady(page: Page, what: string) {
	expect(await scrollsSideways(page), `${what} fits 360px`).toBe(false);
	await expectAccessible(page);
}

/** A student's phone: a browser context of its own, never signed in. */
async function phone(browser: Browser): Promise<BrowserContext> {
	return browser.newContext({ viewport: PHONE });
}

/** Joins by the link and waits for the question, checking it at 360px. */
async function join(student: Page, joinCode: string, name: string) {
	await student.goto(joinPath(joinCode));
	await nameField(student).fill(name);
	await nameField(student).press("Enter");
	await expect(youreIn(student, name)).toBeVisible();
	await expect(student.getByText(PROMPT)).toBeVisible();
	await expect(student.getByLabel(PROMPT).first()).toBeVisible();
	await expect(student.getByText(/Accepted answers?/)).toHaveCount(0);
	await expectPhoneReady(student, "the open short answer question");
}

/** Types an answer into the one text field the prompt names and sends it. */
async function answer(student: Page, text: string) {
	await student.getByLabel(PROMPT).first().fill(text);
	await sendButton(student).click();
	await expect(student.getByText(SENT)).toBeVisible();
	await expectPhoneReady(student, "the sent answer");
}

test("an instructor authors a short answer question, a student answers it, and the results and feedback group and check the answer", async ({ alice, browser }, testInfo) => {
	// Authoring, a phone, the worker's tally and a reveal: longer than the default 30 seconds.
	test.setTimeout(120_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Short answer");
	const collection = await alice.createCollection(title);

	// Alice authors the question through the editor: two accepted answers, case not mattering.
	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Add a question" }).click();
	await page.getByRole("menuitem", { name: SHORT_ANSWER }).or(page.getByRole("link", { name: SHORT_ANSWER })).or(page.getByRole("option", { name: SHORT_ANSWER })).click();
	await expect(page.getByRole("heading", { level: 1, name: "New short answer question" })).toBeVisible();
	await page.getByRole("textbox", { name: "Question", exact: true }).fill(PROMPT);
	await page.getByRole("textbox", { name: "Accepted answer 1", exact: true }).fill("Paris");
	await page.getByRole("button", { name: "Add accepted answer" }).click();
	await page.getByRole("textbox", { name: "Accepted answer 2", exact: true }).fill("Lyon");
	await expect(page.getByRole("switch", { name: "Case matters" }).or(page.getByRole("checkbox", { name: "Case matters" }))).not.toBeChecked();
	await expect(page.getByRole("spinbutton", { name: "Groups to show" }).or(page.getByRole("textbox", { name: "Groups to show" }))).toHaveValue("10");
	await expectAccessible(page);
	await page.getByRole("button", { name: "Add question" }).click();

	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 1 added.");
	await expect(page.getByText(PROMPT)).toBeVisible();
	await expectAccessible(page);

	// She starts a session and opens the question.
	const session = await alice.startSession(collection.id);
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Open question 1" }).click();
	await expect(button(page, "Close question")).toBeVisible();
	const results = page.getByRole("region", { name: "Results" });
	await expect(results).toBeVisible();
	await expectAccessible(page);

	const studentContext = await phone(browser);
	try {
		const student = await studentContext.newPage();
		await join(student, session.joinCode, "Sam");
		await answer(student, " paris. ");

		// The results: one group of one answer, accepted, named for the answer as typed.
		await expect(results.getByText("1 response")).toBeVisible({ timeout: RESULTS_TIMEOUT });
		const group = results.getByRole("listitem").filter({ hasText: "paris." });
		await expect(group).toHaveCount(1, { timeout: RESULTS_TIMEOUT });
		await expect(group).toContainText("Accepted answer");
		await expect(group).toContainText("1 (100%)");
		await expectAccessible(page);

		// She closes the question and reveals the answer: the student is correct and sees both accepted answers.
		await button(page, "Close question").click();
		await expect(button(page, "Reveal answer")).toBeVisible();
		await button(page, "Reveal answer").click();
		await expect(button(page, "Hide answer")).toBeVisible();
		await expectAccessible(page);

		await expect(student.getByText("Correct", { exact: true })).toBeVisible();
		await expect(student.getByText("Accepted answers", { exact: true })).toBeVisible();
		await expect(student.getByText("Paris", { exact: true })).toBeVisible();
		await expect(student.getByText("Lyon", { exact: true })).toBeVisible();
		await expect(sendButton(student)).toHaveCount(0);
		await expectPhoneReady(student, "the student's revealed answer");
	} finally {
		await studentContext.close();
	}
});

test("a student's answer of HTML shows as text in the instructor's results, and no element is made from it", async ({ alice, browser }, testInfo) => {
	test.setTimeout(90_000);
	const { page } = alice;
	const markup = "<img src=x onerror=alert(1)>";
	const title = uniqueTitle(testInfo, "Short answer markup");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, {
		type: "io.github.m-messer.engageed.short-answer",
		prompt: PROMPT,
		content: { acceptedAnswers: ["Paris"] },
	});
	const session = await alice.startSession(collection.id);
	const dialogs: string[] = [];
	page.on("dialog", async (dialog) => {
		dialogs.push(dialog.message());
		await dialog.dismiss();
	});

	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Open question 1" }).click();
	const results = page.getByRole("region", { name: "Results" });
	await expect(results).toBeVisible();

	const studentContext = await phone(browser);
	try {
		const student = await studentContext.newPage();
		await join(student, session.joinCode, "Sam");
		await answer(student, markup);

		const group = results.getByRole("listitem").filter({ hasText: markup });
		await expect(group).toHaveCount(1, { timeout: RESULTS_TIMEOUT });
		await expect(group).toContainText("1 (100%)");
		await expect(group).not.toContainText("Accepted answer");
		await expect(page.locator("img[src='x']")).toHaveCount(0);
		await expect(student.locator("img[src='x']")).toHaveCount(0);
		await expectAccessible(page);
		expect(dialogs).toEqual([]);
	} finally {
		await studentContext.close();
	}
});
