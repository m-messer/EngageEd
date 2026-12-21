import { type QuestionEnvelope as Question } from "@engageed/shared";
import { MCQ_OPTION_MAX_LENGTH } from "@engageed/plugin-mcq";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { ALICE } from "../env.js";
import { expect, expectAccessible, mcq, test } from "../fixtures.js";
import { signInThroughIdp } from "../support/signIn.js";

// The instructor pages, the live session page and the multiple-choice editor
// and summary keep their layout and focus rings through the move onto
// Vuetify utilities and one global stylesheet:
// - at 360px wide no page scrolls sideways, even with long unbroken titles and
//   prompts (criterion 5), and axe still passes at that width;
// - a link, a button and a heading that focus is moved to show a visible
//   outline when focused from the keyboard (criterion 6);
// - question prompts and options keep their line breaks (criterion 7);
// - the open question in a live session is marked by the visible words
//   "Open now", not by colour or border alone (criterion 8).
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

/**
 * An option of 500 wide letters with no break opportunity: the longest
 * MCQ_OPTION_MAX_LENGTH allows.
 */
const UNBREAKABLE_OPTION = "W".repeat(MCQ_OPTION_MAX_LENGTH);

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

/**
 * A text field wraps its long text instead of scrolling it sideways inside
 * the field, where the page's own scroll check cannot see it.
 */
async function expectNoSidewaysScrollInside(locator: Locator) {
	const { scrollWidth, clientWidth } = await locator.evaluate((element) => ({
		scrollWidth: element.scrollWidth,
		clientWidth: element.clientWidth,
	}));
	expect(scrollWidth, "field scroll width").toBeLessThanOrEqual(clientWidth);
}

/** The list item of the question with this prompt on the live session page. */
const sessionQuestion = (page: Page, prompt: string) => page.getByRole("listitem").filter({ hasText: prompt });

/** Opens the live session page and waits for its questions. */
async function gotoSession(page: Page, sessionId: string, title: string, question: Question) {
	await page.goto(`/sessions/${sessionId}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(sessionQuestion(page, question.prompt)).toBeVisible();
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

type Rgba = [number, number, number, number];

/** Parses a computed `rgb()` / `rgba()` colour, in either the comma or the space syntax. */
function parseColour(value: string): Rgba {
	const match = /^rgba?\(([^)]+)\)$/.exec(value.trim());
	if (!match) {
		throw new Error(`Cannot parse the colour ${value}`);
	}
	const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
	return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

/** Paints `top` over the opaque `bottom` (source-over). */
function blend(top: Rgba, bottom: Rgba): Rgba {
	const alpha = top[3];
	return [0, 1, 2].map((i) => top[i] * alpha + bottom[i] * (1 - alpha)).concat(1) as Rgba;
}

/** WCAG 2.2 relative luminance of an opaque sRGB colour. */
function luminance([r, g, b]: Rgba): number {
	const [lr, lg, lb] = [r, g, b].map((channel) => {
		const c = channel / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
}

/** WCAG 2.2 contrast ratio of two opaque colours. */
function contrast(a: Rgba, b: Rgba): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (light + 0.05) / (dark + 0.05);
}

/**
 * The element has keyboard focus and draws an outline of at least 2px whose
 * colour contrasts 3:1 or more (WCAG 1.4.11) with what lies just outside the
 * element, where an offset ring is drawn: the background colours of its
 * ancestors, from its parent up to the first opaque one, painted in order.
 * Returns the measured ratio.
 */
async function expectContrastingFocusRing(locator: Locator, { focusVisible = true } = {}): Promise<number> {
	await expect(locator).toBeFocused();
	const ring = await locator.evaluate((element) => {
		const view = element.ownerDocument.defaultView!;
		const style = view.getComputedStyle(element);
		const backgrounds: string[] = [];
		for (let node = element.parentElement; node; node = node.parentElement) {
			const background = view.getComputedStyle(node).backgroundColor;
			backgrounds.push(background);
			if (/^rgb\(/.test(background) || /^rgba\(.*[,/]\s*1\)$/.test(background)) {
				break;
			}
		}
		return {
			focusVisible: element.matches(":focus-visible"),
			style: style.outlineStyle,
			width: Number.parseFloat(style.outlineWidth),
			color: style.outlineColor,
			backgrounds,
		};
	});
	if (focusVisible) {
		expect(ring.focusVisible, "matches :focus-visible").toBe(true);
	}
	expect(ring.style, "outline-style").not.toBe("none");
	expect(ring.width, "outline-width in px").toBeGreaterThanOrEqual(2);
	// The page canvas is white when no ancestor paints a background.
	let behind: Rgba = [255, 255, 255, 1];
	for (const layer of ring.backgrounds.reverse()) {
		behind = blend(parseColour(layer), behind);
	}
	const ratio = contrast(blend(parseColour(ring.color), behind), behind);
	expect(
		ratio,
		`contrast of the outline ${ring.color} with the background behind it (${ring.backgrounds.join(" over ")})`,
	).toBeGreaterThanOrEqual(3);
	return ratio;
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

	test("the MCQ editor and the question list with a long unbroken option do not scroll sideways and pass axe", async ({
		alice,
	}, testInfo) => {
		const { page } = alice;
		await page.setViewportSize(PHONE);
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);
		const question = await alice.createQuestion(collection.id, mcq("Which is the long one?", [UNBREAKABLE_OPTION, "Mars"]));

		// The question list, where the MCQ summary shows the option.
		await page.goto(`/collections/${collection.id}`);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await expect(page.getByText("Loading the questions…")).toHaveCount(0);
		const option = page.getByText(UNBREAKABLE_OPTION, { exact: true });
		await expect(option).toBeVisible();
		await expectInsideViewport(option);
		await expectNoSidewaysScroll(page);
		await expectAccessible(page);

		// The MCQ editor for that question.
		await page.goto(`/collections/${collection.id}/questions/${question.id}`);
		await expect(page.getByRole("heading", { level: 1, name: "Edit question 1" })).toBeVisible();
		const optionField = page.getByRole("textbox", { name: "Option 1", exact: true });
		await expect(optionField).toHaveValue(UNBREAKABLE_OPTION);
		await expectInsideViewport(optionField);
		await expectNoSidewaysScrollInside(optionField);
		await expectNoSidewaysScroll(page);
		await expectAccessible(page);
	});

	test("the live session page with a long unbroken title and prompt does not scroll sideways and passes axe", async ({
		alice,
	}, testInfo) => {
		const { page } = alice;
		await page.setViewportSize(PHONE);
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);
		const question = await alice.createQuestion(collection.id, mcq(UNBREAKABLE_PROMPT, ["Jupiter", "Mars"]));
		// The fixtures end the session before deleting the collection.
		const session = await alice.startSession(collection.id);

		async function expectFits() {
			const heading = page.getByRole("heading", { level: 1, name: title });
			// The prompt shows in the question list and, once the question has
			// opened, in the results too: each copy must fit.
			const prompts = await page.getByText(UNBREAKABLE_PROMPT, { exact: true }).all();
			expect(prompts.length).toBeGreaterThan(0);
			const joinCode = page.getByText(session.joinCode, { exact: true });
			const backLink = page.getByRole("link", { name: "Back to the collection" });
			for (const element of [heading, ...prompts, joinCode, backLink]) {
				await expect(element).toBeVisible();
				await expectInsideViewport(element);
			}
			await expectNoSidewaysScroll(page);
		}

		// Before a question is opened.
		await gotoSession(page, session.id, title, question);
		await expect(page.getByRole("button", { name: "Open question 1" })).toBeVisible();
		await expectFits();
		await expectAccessible(page);

		// While it is open.
		await page.getByRole("button", { name: "Open question 1" }).click();
		const close = page.getByRole("button", { name: "Close question" });
		await expect(close).toBeVisible();
		await expect(sessionQuestion(page, UNBREAKABLE_PROMPT)).toContainText("Open now");
		await expectInsideViewport(close);
		await expectFits();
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

	test("the session page's back link shows an outline when reached by Tab", async ({ alice }, testInfo) => {
		const { page } = alice;
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);
		const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?"));
		const session = await alice.startSession(collection.id);

		await gotoSession(page, session.id, title, question);
		const backLink = page.getByRole("link", { name: "Back to the collection" });
		await tabTo(page, backLink);
		await expectFocusRing(backLink);
	});

	test("after the session is ended from the keyboard, the heading focus moves to shows an outline", async ({
		alice,
	}, testInfo) => {
		const { page } = alice;
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);
		const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?"));
		const session = await alice.startSession(collection.id);

		await gotoSession(page, session.id, title, question);
		await tabTo(page, page.getByRole("button", { name: "End session" }));
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog");
		await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(dialog.getByRole("button", { name: "End session" })).toBeFocused();
		await page.keyboard.press("Enter");

		// The End session button goes with the live session, so focus moves to the page's h1.
		await expect(page.getByText("This session has ended.")).toBeVisible();
		await expect(page.getByRole("button", { name: "End session" })).toHaveCount(0);
		await expectFocusRing(page.getByRole("heading", { level: 1, name: title }));
	});

	test("when a change made elsewhere removes the focused button, the Questions heading shows an outline", async ({
		alice,
	}, testInfo) => {
		const { page } = alice;
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);
		const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?"));
		const session = await alice.startSession(collection.id);

		await gotoSession(page, session.id, title, question);
		const openFirst = page.getByRole("button", { name: "Open question 1" });
		await tabTo(page, openFirst);

		// Another browser of the same instructor opens the question: its Open
		// button goes, and focus moves to the list's heading rather than the body.
		const response = await alice.request.put(`/api/sessions/${session.id}/current-question`, {
			data: { questionId: question.id },
		});
		expect(response.status(), await response.text()).toBe(200);
		await expect(sessionQuestion(page, question.prompt)).toContainText("Open now");
		await expect(openFirst).toHaveCount(0);
		await expectFocusRing(page.getByRole("heading", { level: 2, name: "Questions", exact: true }));
	});

	test("after signing out in another tab, the session page's Sign in again link shows an outline when reached by Tab", async ({
		alice,
		browser,
	}, testInfo) => {
		const title = unbreakableTitle(testInfo);
		const collection = await alice.createCollection(title);
		const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?"));
		const session = await alice.startSession(collection.id);

		// Sign in afresh rather than reuse alice's saved session: logging that out
		// would sign every other test out with it.
		const context = await browser.newContext();
		try {
			const page = await context.newPage();
			await page.goto("/");
			await signInThroughIdp(page, ALICE);
			await gotoSession(page, session.id, title, question);

			// Log out in a second tab of the same browser. The server drops the
			// session page's live connection, which then finds itself signed out.
			const other = await context.newPage();
			await other.goto("/EducatorHome");
			await other.getByRole("button", { name: "Log out" }).click();
			await expect(other.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
			await other.close();

			const signInAgain = page.getByRole("link", { name: "Sign in again" });
			await expect(signInAgain).toBeVisible();
			await page.bringToFront();
			await tabTo(page, signInAgain);
			await expectFocusRing(signInAgain);
		} finally {
			await context.close();
		}
	});
});

// A button's focus ring must contrast 3:1 or more with the page, dialog or
// toolbar behind it in both themes (criterion 6, WCAG 1.4.11). A ring in a
// filled button's label colour (on-primary, on-error: white in the light theme,
// black in the dark one) would vanish against the page or dialog.
for (const scheme of ["light", "dark"] as const) {
	test.describe(`keyboard focus with a ${scheme} colour scheme`, () => {
		test("the question editor's save button shows a contrasting outline", async ({ alice }, testInfo) => {
			const { page } = alice;
			await page.emulateMedia({ colorScheme: scheme });
			const collection = await alice.createCollection(unbreakableTitle(testInfo));
			const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));

			await page.goto(`/collections/${collection.id}/questions/${question.id}`);
			await expect(page.getByRole("heading", { level: 1, name: "Edit question 1" })).toBeVisible();
			const save = page.getByRole("button", { name: "Save changes" });
			await tabTo(page, save);
			await expectContrastingFocusRing(save);
		});

		test("the delete dialog's Delete button shows a contrasting outline", async ({ alice }, testInfo) => {
			const { page } = alice;
			await page.emulateMedia({ colorScheme: scheme });
			const title = unbreakableTitle(testInfo);
			const collection = await alice.createCollection(title);
			await alice.createQuestion(collection.id, mcq("First question?"));

			await page.goto(`/collections/${collection.id}`);
			await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
			await expect(page.getByText("Loading the questions…")).toHaveCount(0);
			await tabTo(page, page.getByRole("button", { name: "Delete question 1", exact: true }));
			await page.keyboard.press("Enter");
			const dialog = page.getByRole("dialog");
			await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
			await page.keyboard.press("Tab");
			await expectContrastingFocusRing(dialog.getByRole("button", { name: "Delete", exact: true }));
		});

		test("the toolbar's outlined Log out button shows a contrasting outline", async ({ alice }) => {
			const { page } = alice;
			await page.emulateMedia({ colorScheme: scheme });
			await page.goto("/EducatorHome");
			await expect(page.getByRole("heading", { level: 1, name: "Educator Home" })).toBeVisible();
			const logOut = page.getByRole("button", { name: "Log out" });
			await tabTo(page, logOut);
			await expectContrastingFocusRing(logOut);
		});

		test("the question editor's form error that focus moves to shows a contrasting outline", async ({
			alice,
		}, testInfo) => {
			const { page } = alice;
			await page.emulateMedia({ colorScheme: scheme });
			const collection = await alice.createCollection(unbreakableTitle(testInfo));
			const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));

			// The field rules catch every mistake the editor's fields can make, so
			// the form-level error only appears when the whole input fails the
			// shared schema. Serve the stored question with both options under one
			// id: saving it then fails "Each option can appear only once." before
			// anything is sent.
			await page.route(`**/api/collections/${collection.id}/questions/${question.id}`, async (route) => {
				if (route.request().method() !== "GET") {
					return route.fallback();
				}
				const response = await route.fetch();
				const body = await response.json();
				const [first, second] = body.question.content.options;
				second.id = first.id;
				await route.fulfill({ response, json: body });
			});

			await page.goto(`/collections/${collection.id}/questions/${question.id}`);
			await expect(page.getByRole("heading", { level: 1, name: "Edit question 1" })).toBeVisible();
			await tabTo(page, page.getByRole("button", { name: "Save changes" }));
			await page.keyboard.press("Enter");
			const alert = page.locator("#question-form-error");
			await expect(alert).toHaveText(/Each option can appear only once\./);
			// Focus moves there by script, so as on the sign-in error :focus-visible is not required.
			await expectContrastingFocusRing(alert, { focusVisible: false });
		});
	});
}

test("a question prompt keeps its line breaks in the question list",async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = unbreakableTitle(testInfo);
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, mcq("First line\nSecond line\n\nAfter a blank line"));

	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText("Loading the questions…")).toHaveCount(0);

	// innerText follows the rendering: collapsed whitespace would turn the breaks into spaces.
	// The prompt is Markdown (ADR-005), so the blank line starts a second paragraph inside it.
	const prompt = page.locator(".rich-text").filter({ hasText: "First line" });
	await expect(prompt).toBeVisible();
	expect(await prompt.innerText()).toBe("First line\nSecond line\n\nAfter a blank line");
});

test("an option keeps its line breaks in the question list", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = unbreakableTitle(testInfo);
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, mcq("Which one?", ["Option first line\nSecond line\n\nAfter a blank line", "Mars"]));

	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText("Loading the questions…")).toHaveCount(0);

	const option = page.getByText("Option first line", { exact: false });
	await expect(option).toBeVisible();
	expect(await option.innerText()).toBe("Option first line\nSecond line\n\nAfter a blank line");
});

test("a question prompt keeps its line breaks on the live session page", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = unbreakableTitle(testInfo);
	const collection = await alice.createCollection(title);
	const question = await alice.createQuestion(collection.id, mcq("Session first line\nSecond line\n\nAfter a blank line"));
	const session = await alice.startSession(collection.id);

	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const prompt = page.locator(".rich-text").filter({ hasText: "Session first line" });
	await expect(prompt).toBeVisible();
	expect(await prompt.innerText()).toBe(question.prompt);
});

test("the open question in a live session is marked by the visible words Open now", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = unbreakableTitle(testInfo);
	const collection = await alice.createCollection(title);
	const first = await alice.createQuestion(collection.id, mcq("Which planet is largest?"));
	const second = await alice.createQuestion(collection.id, mcq("Which is a noble gas?"));
	const session = await alice.startSession(collection.id);

	await gotoSession(page, session.id, title, first);
	await page.getByRole("button", { name: "Open question 2" }).click();
	await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();

	// Text a sighted user can read, not only a screen reader: d-sr-only text is
	// 1px square, and a toContainText check alone would pass for it.
	const mark = sessionQuestion(page, second.prompt).getByText("Open now", { exact: true });
	await expect(mark).toBeVisible();
	const box = await mark.boundingBox();
	expect(box, "the mark is rendered").not.toBeNull();
	expect(box!.width, "the mark's width in px").toBeGreaterThanOrEqual(24);
	expect(box!.height, "the mark's height in px").toBeGreaterThanOrEqual(12);
	const style = await mark.evaluate((element) => {
		const computed = element.ownerDocument.defaultView!.getComputedStyle(element);
		return { color: computed.color, opacity: computed.opacity };
	});
	expect(style.color, "the mark's text colour").not.toMatch(/^(transparent|rgba\(.*,\s*0\))$/);
	expect(style.opacity, "the mark's opacity").not.toBe("0");

	// Only the open question carries it.
	await expect(page.getByText("Open now", { exact: true })).toHaveCount(1);
	await expect(sessionQuestion(page, first.prompt)).not.toContainText("Open now");
});
