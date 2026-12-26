import { joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";

// Answer feedback, the student's side, end to end (criterion 12, ADR-011):
// Alice opens a question with a Markdown explanation, and two students on
// phones answer it, Sam in a light colour scheme (wrongly) and Dee in a dark
// one (rightly), each in a browser context of their own. Alice closes it: both
// still see the question, closed, with their own answer read-only and no
// verdict. She reveals the answer: each sees their verdict in words, the
// options marked "Correct answer" and "Your choice", and the explanation. She
// hides it: those go and the closed question stays. She opens the next
// question: it is open and answerable. Each closed and revealed view passes
// axe at 360px in its theme.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
const CORRECT_MARK = "Correct answer";
const CHOICE_MARK = "Your choice";
const VERDICTS = ["Correct", "Partly correct", "Incorrect"];
const UNANSWERED = /You didn[’']t answer/;

const CAPITAL = {
	type: "io.github.m-messer.engageed.mcq" as const,
	prompt: "Which city is the capital of France?",
	explanation: "The capital is on the **Seine**.",
	content: {
		options: [
			{ text: "Paris", correct: true },
			{ text: "Lyon", correct: false },
			{ text: "Marseille", correct: false },
		],
	},
};
const CAPITAL_OPTIONS = ["Paris", "Lyon", "Marseille"];
const PLANETS = {
	type: "io.github.m-messer.engageed.mcq" as const,
	prompt: "Which planet is largest?",
	content: { options: [{ text: "Jupiter", correct: true }, { text: "Mars", correct: false }] },
};

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));
const sendButton = (page: Page) => page.getByRole("button", { name: /^Send answer$/ });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const closedStatus = (page: Page) => page.getByRole("status").filter({ hasText: /\bclosed\b/i });
const explanationHeading = (page: Page) => page.getByRole("heading", { name: "Explanation", exact: true });

/** The elements that hold this option's text and the mark, and no other option's text: the option, marked. */
const markedOption = (page: Page, option: string, mark: string) =>
	page
		.locator("*")
		.filter({ hasText: option })
		.filter({ hasText: mark })
		.filter({ hasNotText: new RegExp(CAPITAL_OPTIONS.filter((other) => other !== option).join("|")) });

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

/**
 * The Vuetify theme the page renders, from the class on the app root, as in
 * theme.spec.ts: nothing a role or label could find names it.
 */
async function expectTheme(page: Page, scheme: "light" | "dark") {
	await expect(page.locator(".v-application")).toHaveClass(new RegExp(`(^|\\s)v-theme--${scheme}(\\s|$)`));
}

/** Checks a student's page fits 360px, uses the theme of its colour scheme and passes axe. */
async function expectPhoneReady(page: Page, scheme: "light" | "dark", what: string) {
	expect(await scrollsSideways(page), `${what} fits 360px`).toBe(false);
	await expectTheme(page, scheme);
	await expectAccessible(page);
}

/** A student's phone: a browser context of its own, never signed in, in a colour scheme. */
async function phone(browser: Browser, colorScheme: "light" | "dark"): Promise<BrowserContext> {
	return browser.newContext({ viewport: PHONE, colorScheme });
}

/** Joins by the link, answers the open question with one option and sends it. */
async function joinAndAnswer(student: Page, joinCode: string, name: string, option: string) {
	await student.goto(joinPath(joinCode));
	await nameField(student).fill(name);
	await nameField(student).press("Enter");
	await expect(youreIn(student, name)).toBeVisible();
	await expect(student.getByText(CAPITAL.prompt)).toBeVisible();
	await student.getByRole("radio", { name: option }).check();
	await sendButton(student).click();
	await expect(student.getByText(SENT)).toBeVisible();
}

/** The closed question: prompt, the student's own answer chosen and read-only, no Send answer, "closed" announced. */
async function expectClosed(student: Page, chosen: string) {
	await expect(closedStatus(student)).toBeVisible();
	await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
	await expect(student.getByText(CAPITAL.prompt)).toBeVisible();
	for (const option of CAPITAL_OPTIONS) {
		const radio = student.getByRole("radio", { name: new RegExp(`^${option}\\b`) });
		await expect(radio).toBeDisabled();
		if (option === chosen) {
			await expect(radio).toBeChecked();
		} else {
			await expect(radio).not.toBeChecked();
		}
	}
	await expect(sendButton(student)).toHaveCount(0);
}

/** No verdict, no marks and no explanation. */
async function expectNoFeedback(student: Page) {
	for (const verdict of VERDICTS) {
		await expect(student.getByText(verdict, { exact: true })).toHaveCount(0);
	}
	await expect(student.getByText(UNANSWERED)).toHaveCount(0);
	await expect(student.getByText(CORRECT_MARK)).toHaveCount(0);
	await expect(student.getByText(CHOICE_MARK)).toHaveCount(0);
	await expect(explanationHeading(student)).toHaveCount(0);
}

test("students see their closed answer, then the verdict, marks and explanation on reveal, until it is hidden", async ({ alice, browser }, testInfo) => {
	test.setTimeout(120_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Student feedback");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, CAPITAL);
	await alice.createQuestion(collection.id, PLANETS);
	const session = await alice.startSession(collection.id);

	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Open question 1" }).click();
	await expect(button(page, "Close question")).toBeVisible();

	const samContext = await phone(browser, "light");
	const deeContext = await phone(browser, "dark");
	try {
		const sam = await samContext.newPage();
		const dee = await deeContext.newPage();
		await joinAndAnswer(sam, session.joinCode, "Sam Light", "Lyon");
		await joinAndAnswer(dee, session.joinCode, "Dee Dark", "Paris");

		// Alice closes the question: it stays on both phones, closed, with no verdict.
		await button(page, "Close question").click();
		await expect(button(page, "Reveal answer")).toBeVisible();
		await expectClosed(sam, "Lyon");
		await expectNoFeedback(sam);
		await expectPhoneReady(sam, "light", "the closed question in the light theme");
		await expectClosed(dee, "Paris");
		await expectNoFeedback(dee);
		await expectPhoneReady(dee, "dark", "the closed question in the dark theme");

		// She reveals the answer: each student's verdict, the marks and the explanation.
		await button(page, "Reveal answer").click();
		await expect(button(page, "Hide answer")).toBeVisible();

		await expect(sam.getByText("Incorrect", { exact: true })).toBeVisible();
		await expect(markedOption(sam, "Paris", CORRECT_MARK).first()).toBeVisible();
		await expect(markedOption(sam, "Lyon", CHOICE_MARK).first()).toBeVisible();
		await expect(markedOption(sam, "Lyon", CORRECT_MARK)).toHaveCount(0);
		await expect(markedOption(sam, "Paris", CHOICE_MARK)).toHaveCount(0);
		await expect(markedOption(sam, "Marseille", CORRECT_MARK)).toHaveCount(0);
		await expect(explanationHeading(sam)).toBeVisible();
		await expect(sam.locator("strong", { hasText: "Seine" })).toBeVisible();
		await expect(sam.getByText("**Seine**")).toHaveCount(0);
		await expect(sendButton(sam)).toHaveCount(0);
		await expectPhoneReady(sam, "light", "the revealed answer in the light theme");

		await expect(dee.getByText("Correct", { exact: true })).toBeVisible();
		await expect(markedOption(dee, "Paris", CORRECT_MARK).first()).toBeVisible();
		await expect(markedOption(dee, "Paris", CHOICE_MARK).first()).toBeVisible();
		await expect(markedOption(dee, "Lyon", CHOICE_MARK)).toHaveCount(0);
		await expect(explanationHeading(dee)).toBeVisible();
		await expectPhoneReady(dee, "dark", "the revealed answer in the dark theme");

		// She hides it again: the feedback goes, and the closed question stays.
		await button(page, "Hide answer").click();
		await expect(button(page, "Reveal answer")).toBeVisible();
		await expectNoFeedback(sam);
		await expectClosed(sam, "Lyon");
		await expectNoFeedback(dee);
		await expectClosed(dee, "Paris");

		// She opens the next question: open and answerable again, with no feedback from the last.
		await page.getByRole("button", { name: "Open question 2" }).click();
		await expect(button(page, "Close question")).toBeVisible();
		await expect(sam.getByText(PLANETS.prompt)).toBeVisible();
		await expect(sam.getByText(CAPITAL.prompt)).toHaveCount(0);
		await expect(closedStatus(sam)).toHaveCount(0);
		await expectNoFeedback(sam);
		const jupiter = sam.getByRole("radio", { name: "Jupiter" });
		await expect(jupiter).toBeEnabled();
		await jupiter.check();
		await expect(sendButton(sam)).toBeEnabled();
		await sendButton(sam).click();
		await expect(sam.getByText(SENT)).toBeVisible();
	} finally {
		await samContext.close();
		await deeContext.close();
	}
});
