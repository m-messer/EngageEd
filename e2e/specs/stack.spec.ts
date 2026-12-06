import { joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";

// F12 "STACK question", end to end against the real stack, the STACK checker
// (the STACK API on goemaxima) and the worker included. Alice authors a
// STACK question through the editor. She first types x=1 as the teacher
// answer, which the STACK converter cannot read, so saving is refused with a
// message naming the teacher answer and her draft stays. She replaces it
// with 2x+1, chooses the answer test "Equal up to order" and saves; the list
// shows the teacher answer as maths and the answer test by its label. She
// starts a session and opens the question. Two students on phones, Sam in a
// light colour scheme and Dee in a dark one, each in a browser context of
// their own, type their answers into the maths input: Sam 1+2x (equal to
// 2x+1 up to order) and Dee 3x. Alice's results show the correct group with
// Sam's answer in it and a group for Dee's, each with a count of 1. She
// closes the question and reveals the answer: Sam sees "Correct" and Dee
// "Incorrect", each with the teacher answer shown as maths, and neither sees
// the answer test. Every page and state passes axe, the students' at 360px
// in their theme.
//
// The editor's names are those the unit specs assume: a maths input named
// "Teacher answer", a radio group named "Answer test" whose radios' names
// start with "Equivalent", "Equal up to order", "Factorised" and "Expanded",
// and "Groups to show". MathLive's field is found by its accessible name
// (aria-labelledby); a formula by the text of KaTeX's MathML, as in
// maths-expression.spec.ts.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
/** No maths in the prompt, so every formula on a student's page is the type's own. */
const PROMPT = "Write two x plus one.";
const RESULTS_TIMEOUT = 30_000;
/** What a student must never see of the answer test: its labels in the editor and STACK's own names. */
const ANSWER_TEST_NAMES = /Equivalent|Equal up to order|Factorised|Expanded|AlgEquiv|EqualComAss|FacForm|answer test/i;

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));
const sendButton = (page: Page) => page.getByRole("button", { name: /^Send answer$/ });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** Escapes a string for use inside a regular expression. */
const escapeRegExp = (source: string) => source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A formula KaTeX rendered whose MathML reads exactly `text`, inside `scope`. */
const formula = (scope: Page | Locator, text: string) => scope.locator(".katex-mathml math").filter({ hasText: new RegExp(`^${escapeRegExp(text)}$`) });

/** The radio for an answer test, by the label its name starts with, inside the group named "Answer test". */
function answerTestRadio(page: Page, label: string): Locator {
	const group = page.getByRole("radiogroup", { name: "Answer test" }).or(page.getByRole("group", { name: "Answer test" }));
	return group.getByRole("radio", { name: new RegExp(`^${escapeRegExp(label)}(?![A-Za-z])`) });
}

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

/** The LaTeX a MathLive maths field holds. */
const mathsValue = (field: Locator) => field.evaluate((element) => (element as unknown as { value: string }).value);

/** Empties a MathLive maths field from the keyboard. */
async function clearMaths(page: Page, field: Locator) {
	await field.click();
	await expect(field).toBeFocused();
	await page.keyboard.press("End");
	for (let press = 0; press < 12; press++) {
		await page.keyboard.press("Backspace");
	}
	await expect.poll(() => mathsValue(field)).toBe("");
}

/** Joins by the link and waits for the STACK question, checking it at 360px. */
async function join(student: Page, joinCode: string, name: string, scheme: "light" | "dark") {
	await student.goto(joinPath(joinCode));
	await nameField(student).fill(name);
	await nameField(student).press("Enter");
	await expect(youreIn(student, name)).toBeVisible();
	await expect(student.getByText(PROMPT)).toBeVisible();
	await expect(student.getByLabel(PROMPT).first()).toBeVisible();
	await expect(student.getByText(ANSWER_TEST_NAMES)).toHaveCount(0);
	await expectPhoneReady(student, scheme, "the open STACK question");
}

/** Types an answer into the maths input named by the prompt and sends it. */
async function answer(student: Page, keys: string, scheme: "light" | "dark") {
	await typeMaths(student, student.getByLabel(PROMPT).first(), keys);
	await sendButton(student).click();
	await expect(student.getByText(SENT)).toBeVisible();
	await expectPhoneReady(student, scheme, "the sent answer");
}

test("an instructor authors a STACK question, two students answer it, and the results and feedback check their maths with the chosen answer test", async ({ alice, browser }, testInfo) => {
	// Authoring with a refusal, two phones, a check through STACK and a reveal: longer than the default 30 seconds.
	test.setTimeout(180_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "STACK");
	const collection = await alice.createCollection(title);
	const newQuestionPath = `/collections/${collection.id}/questions/new`;

	// Alice opens a new STACK question: an empty teacher answer, Equivalent chosen, 10 groups.
	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Add a question" }).click();
	await page.getByRole("menuitem", { name: "STACK question" }).or(page.getByRole("link", { name: "STACK question" })).or(page.getByRole("option", { name: "STACK question" })).click();
	await expect(page.getByRole("heading", { level: 1, name: "New STACK question" })).toBeVisible();
	await page.getByRole("textbox", { name: "Question", exact: true }).fill(PROMPT);
	const teacher = page.getByLabel("Teacher answer", { exact: true }).first();
	await expect(teacher).toBeVisible();
	for (const label of ["Equivalent", "Equal up to order", "Factorised", "Expanded"]) {
		await expect(answerTestRadio(page, label)).toHaveCount(1);
	}
	await expect(answerTestRadio(page, "Equivalent")).toBeChecked();
	await expect(page.getByRole("spinbutton", { name: "Groups to show" }).or(page.getByRole("textbox", { name: "Groups to show" }))).toHaveValue("10");
	await expectAccessible(page);

	// A teacher answer STACK cannot read is refused, naming the teacher answer, and the draft stays.
	await typeMaths(page, teacher, "x=1");
	await answerTestRadio(page, "Equal up to order").check();
	await page.getByRole("button", { name: "Add question" }).click();
	await expect(page.getByRole("alert").filter({ hasText: /teacher answer/i })).toBeVisible();
	await expect(page).toHaveURL((url) => url.pathname === newQuestionPath);
	await expect(page.getByRole("textbox", { name: "Question", exact: true })).toHaveValue(PROMPT);
	expect(await mathsValue(teacher)).toBe("x=1");
	await expect(answerTestRadio(page, "Equal up to order")).toBeChecked();
	await expectAccessible(page);

	// She types 2x+1 instead and saves.
	await clearMaths(page, teacher);
	await typeMaths(page, teacher, "2x+1");
	await page.getByRole("button", { name: "Add question" }).click();

	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 1 added.");
	const item = page.getByRole("listitem").filter({ hasText: PROMPT });
	await expect(item).toBeVisible();
	await expect(formula(item, "2x+1")).toHaveCount(1);
	await expect(item).toContainText("Teacher answer");
	await expect(item).toContainText("Equal up to order");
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
		await answer(sam, "1+2x", "light");
		await answer(dee, "3x", "dark");

		// The results: the correct group (2x+1) holds Sam's 1+2x, and Dee's 3x has a group of its own, one answer each.
		await expect(results.getByText("2 responses")).toBeVisible();
		const groups = results.getByRole("listitem");
		const correctGroup = groups.filter({ has: formula(page, "2x+1") });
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

		// She closes the question and reveals the answer: Sam is correct, Dee is not, both see 2x+1 as maths and neither sees the answer test.
		await button(page, "Close question").click();
		await expect(button(page, "Reveal answer")).toBeVisible();
		await button(page, "Reveal answer").click();
		await expect(button(page, "Hide answer")).toBeVisible();
		await expectAccessible(page);

		await expect(sam.getByText("Correct", { exact: true })).toBeVisible();
		await expect(sam.getByText(/Accepted answer/)).toBeVisible();
		await expect(formula(sam, "2x+1")).toHaveCount(1);
		await expect(sendButton(sam)).toHaveCount(0);
		await expect(sam.getByText(/could not check/i)).toHaveCount(0);
		await expect(sam.getByText(ANSWER_TEST_NAMES)).toHaveCount(0);
		await expectPhoneReady(sam, "light", "Sam's revealed answer");

		await expect(dee.getByText("Incorrect", { exact: true })).toBeVisible();
		await expect(dee.getByText(/Accepted answer/)).toBeVisible();
		await expect(formula(dee, "2x+1")).toHaveCount(1);
		await expect(sendButton(dee)).toHaveCount(0);
		await expect(dee.getByText(ANSWER_TEST_NAMES)).toHaveCount(0);
		await expectPhoneReady(dee, "dark", "Dee's revealed answer");
	} finally {
		await samContext.close();
		await deeContext.close();
	}
});
