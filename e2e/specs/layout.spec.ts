import type { Locator, Page, TestInfo } from "@playwright/test";
import { expect, expectAccessible, mcq, test } from "../fixtures.js";

// The instructor pages keep their layout and focus rings through the move onto
// Vuetify utilities and one global stylesheet:
// - at 360px wide no page scrolls sideways, even with long unbroken titles and
//   prompts (criterion 5), and axe still passes at that width;
// - a link, a button and a heading that focus is moved to show a visible
//   outline when focused from the keyboard (criterion 6);
// - question prompts keep their line breaks (criterion 7).
// These held before the refactor too: they are characterisation tests.

const PHONE = { width: 360, height: 740 };
const SIGN_IN_LINK = "Sign in with your institution account";

let tokenCounter = 0;

/**
 * Letters and digits only, unique to this test: no space, hyphen or other
 * break opportunity, so it cannot split a long word into wrappable pieces.
 */
function unbreakableToken(testInfo: TestInfo): string {
	tokenCounter += 1;
	return `w${testInfo.workerIndex}x${Date.now().toString(36)}x${tokenCounter}`;
}

/**
 * A collection title of 120 wide letters with no break opportunity, well
 * under COLLECTION_TITLE_MAX_LENGTH (200). Unwrapped, it is several times
 * wider than a 360px screen.
 */
function unbreakableTitle(testInfo: TestInfo): string {
	return `${"W".repeat(120)}${unbreakableToken(testInfo)}`;
}

/** A prompt of 400 wide letters with no break opportunity (QUESTION_PROMPT_MAX_LENGTH is 2000). */
const UNBREAKABLE_PROMPT = "M".repeat(400);

/** The page does not scroll sideways: nothing is wider than the viewport. */
async function expectNoSidewaysScroll(page: Page) {
	// A string, as in theme.spec.ts: this workspace compiles without the DOM types.
	const { scrollWidth, clientWidth } = await page.evaluate<{ scrollWidth: number; clientWidth: number }>(
		"({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })",
	);
	expect(scrollWidth, "page scroll width").toBeLessThanOrEqual(clientWidth);
}

/**
 * The element lies inside the viewport horizontally. This catches long text
 * that a container clips instead of wrapping, which the scroll check alone
 * would miss.
 */
async function expectInsideViewport(locator: Locator) {
	const box = await locator.boundingBox();
	expect(box, "element is rendered").not.toBeNull();
	expect(box!.x).toBeGreaterThanOrEqual(0);
	expect(box!.x + box!.width).toBeLessThanOrEqual(PHONE.width);
}

/** Presses Tab until the target has focus, as a keyboard user would reach it. */
async function tabTo(page: Page, target: Locator, maxPresses = 200) {
	for (let i = 0; i < maxPresses; i++) {
		await page.keyboard.press("Tab");
		if (await target.evaluate((element) => element === element.ownerDocument.activeElement)) {
			return;
		}
	}
	throw new Error(`Did not reach the element within ${maxPresses} presses of Tab`);
}

/**
 * The element has keyboard focus (it matches :focus-visible) and draws an
 * outline of at least 2px that is not transparent.
 */
async function expectFocusRing(locator: Locator) {
	await expect(locator).toBeFocused();
	const ring = await locator.evaluate((element) => {
		const style = element.ownerDocument.defaultView!.getComputedStyle(element);
		return {
			focusVisible: element.matches(":focus-visible"),
			style: style.outlineStyle,
			width: Number.parseFloat(style.outlineWidth),
			color: style.outlineColor,
		};
	});
	expect(ring.focusVisible, "matches :focus-visible").toBe(true);
	expect(ring.style, "outline-style").not.toBe("none");
	expect(ring.width, "outline-width in px").toBeGreaterThanOrEqual(2);
	expect(ring.color, "outline-color").not.toMatch(/^(transparent|rgba\(.*,\s*0\))$/);
}

test.describe("at 360px wide", () => {
	test("the sign-in page does not scroll sideways and passes axe", async ({ browser }) => {
		const context = await browser.newContext({ viewport: PHONE });
		try {
			const page = await context.newPage();
			await page.goto("/");
			await expect(page.getByRole("heading", { level: 2, name: "Educator sign-in" })).toBeVisible();
			const signIn = page.getByRole("link", { name: SIGN_IN_LINK });
			await expect(signIn).toBeVisible();
			await expectInsideViewport(signIn);
			await expectNoSidewaysScroll(page);
			await expectAccessible(page);
		} finally {
			await context.close();
		}
	});

	test("the instructor's pages with a long unbroken title and prompt do not scroll sideways and pass axe", async ({
		alice,
	}, testInfo) => {
		const { page } = alice;
		await page.setViewportSize(PHONE);
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);
		const question = await alice.createQuestion(collection.id, mcq(UNBREAKABLE_PROMPT, ["Jupiter", "Mars"]));

		// The instructor home, listing the collection.
		await page.goto("/EducatorHome");
		await expect(page.getByRole("heading", { level: 1, name: "Educator Home" })).toBeVisible();
		await expect(page.getByText("Loading your collections…")).toHaveCount(0);
		const link = page.getByRole("link", { name: title, exact: true });
		await expect(link).toBeVisible();
		await expectInsideViewport(link);
		await expectNoSidewaysScroll(page);
		await expectAccessible(page);

		// The collection, whose question list holds the question.
		await page.goto(`/collections/${collection.id}`);
		const heading = page.getByRole("heading", { level: 1, name: title });
		await expect(heading).toBeVisible();
		await expect(page.getByText("Loading the questions…")).toHaveCount(0);
		const prompt = page.getByText(UNBREAKABLE_PROMPT, { exact: true });
		await expect(prompt).toBeVisible();
		await expectInsideViewport(heading);
		await expectInsideViewport(prompt);
		await expectNoSidewaysScroll(page);
		await expectAccessible(page);

		// The question editor for that question, whose back link names the collection.
		await page.goto(`/collections/${collection.id}/questions/${question.id}`);
		await expect(page.getByRole("heading", { level: 1, name: "Edit question 1" })).toBeVisible();
		const promptField = page.getByRole("textbox", { name: "Question", exact: true });
		await expect(promptField).toHaveValue(UNBREAKABLE_PROMPT);
		const backLink = page.getByRole("link", { name: `Back to ${title}` });
		await expect(backLink).toBeVisible();
		await expectInsideViewport(promptField);
		await expectInsideViewport(backLink);
		await expectNoSidewaysScroll(page);
		await expectAccessible(page);
	});
});

test.describe("keyboard focus", () => {
	test("the sign-in button shows an outline when reached by Tab", async ({ browser }) => {
		const context = await browser.newContext();
		try {
			const page = await context.newPage();
			await page.goto("/");
			// Single sign-on is a full-page round trip, so the button is a link styled as a button.
			const signIn = page.getByRole("link", { name: SIGN_IN_LINK });
			await expect(signIn).toBeVisible();
			await tabTo(page, signIn);
			await expectFocusRing(signIn);
		} finally {
			await context.close();
		}
	});

	test("a collection link and the heading focus moves to on the collection page show an outline", async ({
		alice,
	}, testInfo) => {
		const { page } = alice;
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);

		await page.goto("/EducatorHome");
		await expect(page.getByText("Loading your collections…")).toHaveCount(0);
		const link = page.getByRole("link", { name: title, exact: true });
		await expect(link).toBeVisible();
		await tabTo(page, link);
		await expectFocusRing(link);

		// Following the link from the keyboard moves focus to the new page's h1.
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
		const heading = page.getByRole("heading", { level: 1, name: title });
		await expect(heading).toBeVisible();
		await expectFocusRing(heading);
	});

	test("after a question is deleted from the keyboard, the heading focus moves to shows an outline", async ({
		alice,
	}, testInfo) => {
		const { page } = alice;
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);
		await alice.createQuestion(collection.id, mcq("First question?"));
		await alice.createQuestion(collection.id, mcq("Second question?"));

		await page.goto(`/collections/${collection.id}`);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await expect(page.getByText("Loading the questions…")).toHaveCount(0);

		const deleteSecond = page.getByRole("button", { name: "Delete question 2", exact: true });
		await tabTo(page, deleteSecond);
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(dialog.getByRole("button", { name: "Delete", exact: true })).toBeFocused();
		await page.keyboard.press("Enter");

		// The deleted question's neighbour takes focus, by its heading.
		await expect(page.getByRole("heading", { level: 3, name: "Question 2", exact: true })).toHaveCount(0);
		await expectFocusRing(page.getByRole("heading", { level: 3, name: "Question 1", exact: true }));
	});
});

test("a question prompt keeps its line breaks in the question list", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = unbreakableTitle(testInfo);
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, mcq("First line\nSecond line\n\nAfter a blank line"));

	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText("Loading the questions…")).toHaveCount(0);

	// innerText follows the rendering: collapsed whitespace would turn the breaks into spaces.
	const prompt = page.getByText("First line", { exact: false });
	await expect(prompt).toBeVisible();
	expect(await prompt.innerText()).toBe("First line\nSecond line\n\nAfter a blank line");
});
