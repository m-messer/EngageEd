import { joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";

// F12 "Maths expression", end to end against the real stack, the checker
// (compareExpressions) and the worker included (criteria 1, 3, 4, 6, 7, 8).
// Alice authors a maths question through the editor, typing the accepted
// answer 2x into MathLive's maths field, starts a session and opens it. Two
// students on phones, Sam in a light colour scheme and Dee in a dark one,
// each in a browser context of their own, type their answers into the maths
// input: Sam x+x (equivalent to 2x) and Dee 3x. Alice's results show the
// correct group with Sam's answer in it and a group for Dee's, each with a
// count of 1. She closes the question and reveals the answer: Sam sees
// "Correct" and Dee "Incorrect", each with the accepted answer shown as maths.
// Every page and state passes axe, the students' at 360px in their theme.
//
// MathLive's field is found by its accessible name (aria-labelledby). A
// formula's accessible name is its spoken English, and the LaTeX annotation
// is sanitised away (ADR-005), so a formula is found by the text of KaTeX's
// MathML instead: for 2x and 3x, the same characters.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
/** No maths in the prompt, so every formula on a student's page is the type's own. */
const PROMPT = "Simplify x plus x.";
const RESULTS_TIMEOUT = 30_000;

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));
const sendButton = (page: Page) => page.getByRole("button", { name: /^Send answer$/ });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** A formula KaTeX rendered whose MathML reads exactly `text` (letters and digits only), inside `scope`. */
const formula = (scope: Page | Locator, text: string) => scope.locator(".katex-mathml math").filter({ hasText: new RegExp(`^${text}$`) });

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

/** The Vuetify theme the page renders, from the class on the app root, as in theme.spec.ts. */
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

/** Types into MathLive's maths field from the keyboard, as a student or instructor does. */
async function typeMaths(page: Page, field: Locator, keys: string) {
	await field.click();
	await expect(field).toBeFocused();
	await page.keyboard.type(keys);
}

/** Joins by the link and waits for the maths question, checking it at 360px. */
async function join(student: Page, joinCode: string, name: string, scheme: "light" | "dark") {
	await student.goto(joinPath(joinCode));
	await nameField(student).fill(name);
	await nameField(student).press("Enter");
	await expect(youreIn(student, name)).toBeVisible();
	await expect(student.getByText(PROMPT)).toBeVisible();
	await expect(student.getByLabel(PROMPT).first()).toBeVisible();
	await expectPhoneReady(student, scheme, "the open maths question");
}

/** Types an answer into the maths input named by the prompt and sends it. */
async function answer(student: Page, keys: string, scheme: "light" | "dark") {
	await typeMaths(student, student.getByLabel(PROMPT).first(), keys);
	await sendButton(student).click();
	await expect(student.getByText(SENT)).toBeVisible();
	await expectPhoneReady(student, scheme, "the sent answer");
}

test("an instructor authors a maths expression question, two students answer it, and the results and feedback group and check their maths", async ({ alice, browser }, testInfo) => {
	// Authoring, two phones, a check through the checker and a reveal: longer than the default 30 seconds.
	test.setTimeout(150_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Maths expression");
	const collection = await alice.createCollection(title);

	// Alice authors the question through the editor, typing the accepted answer into the maths field.
	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Add a question" }).click();
	await page.getByRole("menuitem", { name: "Maths expression" }).or(page.getByRole("link", { name: "Maths expression" })).or(page.getByRole("option", { name: "Maths expression" })).click();
	await expect(page.getByRole("heading", { level: 1, name: "New maths expression question" })).toBeVisible();
	await page.getByRole("textbox", { name: "Question", exact: true }).fill(PROMPT);
	const accepted = page.getByLabel("Accepted answer 1", { exact: true }).first();
	await expect(accepted).toBeVisible();
	await expect(page.getByRole("spinbutton", { name: "Groups to show" }).or(page.getByRole("textbox", { name: "Groups to show" }))).toHaveValue("10");
	await expectAccessible(page);
	await typeMaths(page, accepted, "2x");
	await page.getByRole("button", { name: "Add question" }).click();

	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 1 added.");
	await expect(page.getByText(PROMPT)).toBeVisible();
	await expect(formula(page, "2x")).toHaveCount(1);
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

	const samContext = await phone(browser, "light");
	const deeContext = await phone(browser, "dark");
	try {
		const sam = await samContext.newPage();
		const dee = await deeContext.newPage();
		await join(sam, session.joinCode, "Sam Light", "light");
		await join(dee, session.joinCode, "Dee Dark", "dark");
		await answer(sam, "x+x", "light");
		await answer(dee, "3x", "dark");

		// The results: the correct group (2x) holds Sam's x+x, and Dee's 3x has a group of its own, one answer each.
		await expect(results.getByText("2 responses")).toBeVisible();
		const groups = results.getByRole("listitem");
		const correctGroup = groups.filter({ has: formula(page, "2x") });
		await expect(correctGroup).toHaveCount(1, { timeout: RESULTS_TIMEOUT });
		await expect(correctGroup).toContainText("Correct", { timeout: RESULTS_TIMEOUT });
		await expect(correctGroup).toContainText("1 (50%)", { timeout: RESULTS_TIMEOUT });
		const deeGroup = groups.filter({ has: formula(page, "3x") });
		await expect(deeGroup).toHaveCount(1, { timeout: RESULTS_TIMEOUT });
		await expect(deeGroup).toContainText("1 (50%)");
		await expect(deeGroup).not.toContainText("Correct");
		await expect(results.getByText(/Checking:\s*0/)).toBeVisible({ timeout: RESULTS_TIMEOUT });
		await expect(results.getByText(/Could not check:\s*0/)).toBeVisible();
		await expectAccessible(page);

		// She closes the question and reveals the answer: Sam is correct, Dee is not, and both see 2x as maths.
		await button(page, "Close question").click();
		await expect(button(page, "Reveal answer")).toBeVisible();
		await button(page, "Reveal answer").click();
		await expect(button(page, "Hide answer")).toBeVisible();
		await expectAccessible(page);

		await expect(sam.getByText("Correct", { exact: true })).toBeVisible();
		await expect(sam.getByText(/Accepted answers?/)).toBeVisible();
		await expect(formula(sam, "2x")).toHaveCount(1);
		await expect(sendButton(sam)).toHaveCount(0);
		await expect(sam.getByText(/could not check/i)).toHaveCount(0);
		await expectPhoneReady(sam, "light", "Sam's revealed answer");

		await expect(dee.getByText("Incorrect", { exact: true })).toBeVisible();
		await expect(dee.getByText(/Accepted answers?/)).toBeVisible();
		await expect(formula(dee, "2x")).toHaveCount(1);
		await expect(sendButton(dee)).toHaveCount(0);
		await expectPhoneReady(dee, "dark", "Dee's revealed answer");
	} finally {
		await samContext.close();
		await deeContext.close();
	}
});
