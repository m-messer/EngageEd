import { joinPath, UNREADABLE_ANSWER } from "@engageed/shared";
import type { Locator, Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";

// F13 "Parse preview" (ADR-014), end to end against the real stack with the
// preview checker pool. Alice has a collection with a Maths expression
// question and a STACK question, starts a session and opens the first. Sam,
// on a phone in a browser context of his own, joins by the link and types x^
// into the maths input: the polite region below it gives the reason the
// answer cannot be read, with an icon, Send answer is disabled and says why
// through aria-describedby. He types the exponent, and the region shows "We
// read your answer as" with the maths; Send answer comes back and the answer
// is accepted. Alice then opens the STACK question. Sam types 2xy and sees
// STACK's own reading of it as maths, and may send. Every state passes axe at
// 360px.
//
// MathLive's field is found by its accessible name, as in the other maths
// specs. Previews wait 600 ms after the last key and may reach a checker that
// is still cold, so every assertion on a reading has a generous timeout.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
/** No maths in either prompt, so every formula on the student's page is the answer's or its reading. */
const SQUARE_PROMPT = "Square the letter x.";
const PRODUCT_PROMPT = "Multiply two by x by y.";
const READ_AS = "We read your answer as";
const PREVIEW_TIMEOUT = 15_000;

/** A fraction nested deeply enough that its reading is wider than 360px. */
const LONG_FRACTION_KEYS = "1+2/(3+4/(5+6/(7+8/(9+10/(11+12/(13+14/(15+16)))))))+abcdefghijklmnopqrstuvwxyz";

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));
const sendButton = (page: Page) => page.getByRole("button", { name: /^Send answer$/ });

/** The polite live region below the maths input that holds the reading. */
const previewRegion = (page: Page) => page.locator("[aria-live=polite]").filter({ hasText: READ_AS });

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

/** Checks a student's page fits 360px and passes axe. */
async function expectPhoneReady(page: Page, what: string) {
	expect(await scrollsSideways(page), `${what} fits 360px`).toBe(false);
	await expectAccessible(page);
}

/** Types into MathLive's maths field from the keyboard, as a student does. */
async function typeMaths(page: Page, field: Locator, keys: string) {
	await field.click();
	await expect(field).toBeFocused();
	await page.keyboard.type(keys);
}

test("a student sees why an answer cannot be read, corrects it, and sees how STACK reads the next one", async ({ alice, browser }, testInfo) => {
	// Two questions, two checkers, a debounce and a phone: longer than the default 30 seconds.
	test.setTimeout(150_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Parse preview");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, { type: "io.github.m-messer.engageed.maths-expression", prompt: SQUARE_PROMPT, content: { acceptedAnswers: ["x^2"] } });
	await alice.createQuestion(collection.id, { type: "io.github.m-messer.engageed.stack", prompt: PRODUCT_PROMPT, content: { teacherAnswer: "2xy", answerTest: "AlgEquiv" } });
	const session = await alice.startSession(collection.id);

	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Open question 1" }).click();
	await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();

	const context = await browser.newContext({ viewport: PHONE, colorScheme: "light" });
	try {
		const sam = await context.newPage();
		await sam.goto(joinPath(session.joinCode));
		await nameField(sam).fill("Sam");
		await nameField(sam).press("Enter");
		await expect(youreIn(sam, "Sam")).toBeVisible();
		await expect(sam.getByText(SQUARE_PROMPT)).toBeVisible();
		const field = sam.getByLabel(SQUARE_PROMPT).first();
		await expect(sam.locator("math-field")).toBeVisible();
		await expectPhoneReady(sam, "the open maths question");

		// An answer that cannot be read: the reason, with an icon, and Send answer waits and says why.
		await typeMaths(sam, field, "x^");
		await expect(sendButton(sam), "Send answer waits for the preview").toBeDisabled();
		const reason = sam.getByText(UNREADABLE_ANSWER);
		await expect(reason).toBeVisible({ timeout: PREVIEW_TIMEOUT });
		await expect(sam.locator("[aria-live=polite]").filter({ hasText: UNREADABLE_ANSWER }).locator(".v-icon")).not.toHaveCount(0);
		await expect(sendButton(sam)).toBeDisabled();
		await expect(sendButton(sam)).toHaveAccessibleDescription(UNREADABLE_ANSWER);
		await expectPhoneReady(sam, "the unreadable answer");

		// Correcting it: the reading appears as maths, and Send answer comes back.
		await sam.keyboard.type("2");
		await expect(previewRegion(sam)).toBeVisible({ timeout: PREVIEW_TIMEOUT });
		await expect(previewRegion(sam).locator(".katex")).not.toHaveCount(0);
		await expect(sam.getByText(UNREADABLE_ANSWER)).toHaveCount(0);
		await expect(sendButton(sam)).toBeEnabled();
		await expectPhoneReady(sam, "the read answer");

		await sendButton(sam).click();
		await expect(sam.getByText(SENT)).toBeVisible();
		await expectPhoneReady(sam, "the sent answer");

		// A STACK question: its own reading of 2xy shows, with the product written out, and Send answer is enabled.
		await page.getByRole("button", { name: "Open question 2" }).click();
		await expect(sam.getByText(PRODUCT_PROMPT)).toBeVisible();
		const stackField = sam.getByLabel(PRODUCT_PROMPT).first();
		await expect(sam.locator("math-field")).toBeVisible();
		await expect(sendButton(sam)).toBeEnabled();
		await typeMaths(sam, stackField, "2xy");
		await expect(sendButton(sam), "Send answer waits for the preview").toBeDisabled();
		await expect(previewRegion(sam)).toBeVisible({ timeout: PREVIEW_TIMEOUT });
		await expect(previewRegion(sam).locator(".katex")).not.toHaveCount(0);
		// STACK writes the product with a dot (U+22C5), which an echo of 2xy would not.
		await expect(previewRegion(sam).locator(".katex")).toContainText("\u22C5");
		await expect(sendButton(sam)).toBeEnabled();
		await expectPhoneReady(sam, "STACK's reading");

		// A long reading scrolls in its own box instead of widening the page.
		await stackField.click();
		await sam.keyboard.press("Control+a");
		await sam.keyboard.press("Backspace");
		await typeMaths(sam, stackField, LONG_FRACTION_KEYS);
		await expect(previewRegion(sam)).toBeVisible({ timeout: PREVIEW_TIMEOUT });
		await expect(previewRegion(sam).locator(".katex")).not.toHaveCount(0);
		await expectPhoneReady(sam, "a long reading");
	} finally {
		await context.close();
	}
});
