import { joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F8 "responses and live results" end to end (criterion 16, the old F9
// smoke): Alice starts a session and opens a multiple-choice question; a
// student on a phone, in a browser context of their own with no sign-in,
// joins by the link and answers from the keyboard; Alice's results count it
// within a few seconds (the worker tallies in batches), and move when the
// student changes the answer. Alice closes the question, and the student is
// told it is closed and cannot send, before and after she clears it from
// students' screens. A select-all-that-apply question
// follows. Every page reached passes axe.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
const CLOSED = "This question is closed";
/** The worker tallies answers in batches: give a count time to arrive. */
const TALLY = { timeout: 20_000 };

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const joinButton = (page: Page) => page.getByRole("button", { name: /^Join\b/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));
const sendButton = (page: Page) => page.getByRole("button", { name: /^Send answer$/ });

/** The "Open" button of the nth question, named for it by number or prompt. */
const openButton = (page: Page, n: number, prompt: string) =>
	page.getByRole("button", { name: new RegExp(`^Open\\b.*(question ${n}\\b|${prompt.replace(/[?+.]/g, "\\$&")})`, "i") });

/** The instructor's results: a region named for them. */
const resultsRegion = (page: Page) => page.getByRole("region", { name: /results/i });

/** The innermost element of the results holding the option's text and a progress bar: its row. */
const optionRow = (page: Page, option: string) =>
	resultsRegion(page).locator("*").filter({ hasText: option }).filter({ has: page.getByRole("progressbar") }).last();

/** A row's text shows this count: the number on its own, not part of a percentage. */
const showsCount = (count: number) => new RegExp(`(?<![\\d.])${count}(?![\\d.]|\\s?%)`);
/** A row's text shows this percentage. */
const showsPercent = (percent: number) => new RegExp(`(?<![\\d.])${percent}(\\.0)?\\s?%`);

/** Waits for an option's row to show its count and percentage as text. */
async function expectTally(page: Page, option: string, count: number, percent: number) {
	const row = optionRow(page, option);
	await expect.poll(async () => row.innerText(), { ...TALLY, message: `${option}: ${count}` }).toMatch(showsCount(count));
	await expect.poll(async () => row.innerText(), { ...TALLY, message: `${option}: ${percent}%` }).toMatch(showsPercent(percent));
}

/** A student's phone: a browser context of its own, never signed in. */
async function phone(browser: Browser): Promise<BrowserContext> {
	return browser.newContext({ viewport: PHONE });
}

/** Checks a page fits the phone's width and passes axe. */
async function expectPhoneReady(page: Page, what: string) {
	expect(await scrollsSideways(page), `${what} fits 360px`).toBe(false);
	await expectAccessible(page);
}

/** Presses Tab until `target` has focus, as a keyboard user would. */
async function tabTo(page: Page, target: Locator, what: string) {
	for (let i = 0; i < 25; i++) {
		try {
			await expect(target).toBeFocused({ timeout: 200 });
			return;
		} catch {
			await page.keyboard.press("Tab");
		}
	}
	await expect(target, `${what} is reached with Tab`).toBeFocused();
}

test("a student answers an open question and the instructor sees the counts live", async ({ alice, browser }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Responses");
	const collection = await alice.createCollection(title);
	const planets = await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));
	const primes = await alice.createQuestion(collection.id, {
		type: "io.github.m-messer.engageed.mcq",
		prompt: "Which of these are prime?",
		content: {
			allowMultiple: true,
			options: [
				{ text: "Seven", correct: true },
				{ text: "Nine", correct: false },
				{ text: "Eleven", correct: true },
			],
		},
	});
	const session = await alice.startSession(collection.id);

	// Alice opens the first question; nobody has answered yet.
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await openButton(page, 1, planets.prompt).click();
	await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
	await expect(resultsRegion(page)).toBeVisible();
	await expectTally(page, "Jupiter", 0, 0);
	await expectTally(page, "Mars", 0, 0);
	await expect(resultsRegion(page)).toContainText(/(?<!\d)0 responses\b/);
	await expect(optionRow(page, "Jupiter")).toContainText(/\bCorrect\b/);
	await expect(optionRow(page, "Mars")).not.toContainText(/\bCorrect\b/);
	await expectAccessible(page);

	const context = await phone(browser);
	try {
		// The student joins by the link and sees the open question.
		const student = await context.newPage();
		await student.goto(joinPath(session.joinCode));
		await nameField(student).fill("Sam Student");
		await nameField(student).press("Enter");
		await expect(youreIn(student, "Sam Student")).toBeVisible();
		await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
		await expect(student.getByText(planets.prompt)).toBeVisible();
		const jupiter = student.getByRole("radio", { name: "Jupiter" });
		const mars = student.getByRole("radio", { name: "Mars" });
		await expect(jupiter).toBeVisible();
		await expect(mars).toBeVisible();
		await expectPhoneReady(student, "the student's question");

		// From the keyboard only: Tab to the options, choose Mars, Tab to Send answer, Enter.
		await tabTo(student, jupiter, "the first option");
		await student.keyboard.press("ArrowDown");
		await expect(mars).toBeChecked();
		await expect(mars).toBeFocused();
		await student.keyboard.press("Tab");
		await expect(sendButton(student)).toBeFocused();
		await student.keyboard.press("Enter");
		await expect(student.getByText(SENT)).toBeVisible();
		await expectPhoneReady(student, "the question with its answer sent");

		// Alice's results count it.
		await expectTally(page, "Mars", 1, 100);
		await expectTally(page, "Jupiter", 0, 0);
		await expect(resultsRegion(page)).toContainText(/(?<!\d)1 response\b/, TALLY);

		// The student changes their answer and the counts move.
		await jupiter.focus();
		await student.keyboard.press("Space");
		await expect(jupiter).toBeChecked();
		await expect(student.getByText(SENT)).toHaveCount(0);
		await sendButton(student).focus();
		await student.keyboard.press("Enter");
		await expect(student.getByText(SENT)).toBeVisible();
		await expectTally(page, "Jupiter", 1, 100);
		await expectTally(page, "Mars", 0, 0);
		await expect(resultsRegion(page)).toContainText(/(?<!\d)1 response\b/);

		// Alice closes the question: the question stays on the student's screen (ADR-011), and the
		// student is told, live, that it is closed and cannot send. Then she clears it from
		// students' screens, and they still cannot send; Alice's results stay.
		await page.getByRole("button", { name: "Close question" }).click();
		await expect(page.getByRole("button", { name: "Close question" })).toHaveCount(0);
		await expect(student.getByText(CLOSED)).toBeVisible();
		await expect(student.getByRole("button", { name: /^Send answer$/, disabled: false })).toHaveCount(0);
		await page.getByRole("button", { name: "Clear question" }).click();
		await expect(page.getByRole("button", { name: "Clear question" })).toHaveCount(0);
		await expect(student.getByText(CLOSED)).toBeVisible();
		await expect(sendButton(student)).toBeDisabled();
		await expectPhoneReady(student, "the closed question");
		await expectTally(page, "Jupiter", 1, 100);
		await expectTally(page, "Mars", 0, 0);
		await expectAccessible(page);

		// A select-all-that-apply question: checkboxes, and percentages of the one response.
		await openButton(page, 2, primes.prompt).click();
		await expect(resultsRegion(page)).not.toContainText("Jupiter");
		await expectTally(page, "Seven", 0, 0);
		await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
		await expect(student.getByText(primes.prompt)).toBeVisible();
		await expect(student.getByText("Select all that apply")).toBeVisible();
		for (const option of ["Seven", "Eleven"]) {
			await student.getByRole("checkbox", { name: option }).focus();
			await student.keyboard.press("Space");
			await expect(student.getByRole("checkbox", { name: option })).toBeChecked();
		}
		await expectPhoneReady(student, "the select-all question");
		await sendButton(student).focus();
		await student.keyboard.press("Enter");
		await expect(student.getByText(SENT)).toBeVisible();
		await expectTally(page, "Seven", 1, 100);
		await expectTally(page, "Nine", 0, 0);
		await expectTally(page, "Eleven", 1, 100);
		await expect(resultsRegion(page)).toContainText(/(?<!\d)1 response\b/);
		await expectAccessible(page);
	} finally {
		await context.close();
	}
});

test("in a dark colour scheme the student's question and the instructor's results pass axe", async ({ alice, browser }, testInfo) => {
	const collection = await alice.createCollection(uniqueTitle(testInfo, "Responses dark"));
	const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));
	const session = await alice.startSession(collection.id);
	const open = await alice.request.put(`/api/sessions/${session.id}/current-question`, { data: { questionId: question.id } });
	expect(open.status(), await open.text()).toBe(200);

	const context = await browser.newContext({ viewport: PHONE, colorScheme: "dark" });
	try {
		const student = await context.newPage();
		await student.goto(joinPath(session.joinCode));
		await nameField(student).fill("Dee Dark");
		await joinButton(student).click();
		await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
		await expect(student.getByText(question.prompt)).toBeVisible();
		await expectPhoneReady(student, "the open question in the dark theme");

		await student.getByRole("radio", { name: "Mars" }).check();
		await sendButton(student).click();
		await expect(student.getByText(SENT)).toBeVisible();
		await expectPhoneReady(student, "the sent answer in the dark theme");

		await alice.page.emulateMedia({ colorScheme: "dark" });
		await alice.page.goto(`/sessions/${session.id}`);
		await expectTally(alice.page, "Mars", 1, 100);
		await expectAccessible(alice.page);

		const close = await alice.request.put(`/api/sessions/${session.id}/current-question`, { data: { questionId: null } });
		expect(close.status(), await close.text()).toBe(200);
		await expect(student.getByText(CLOSED)).toBeVisible();
		await expectPhoneReady(student, "the closed question in the dark theme");
	} finally {
		await context.close();
	}
});
