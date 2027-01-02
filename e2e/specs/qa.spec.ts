import { joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F18 "Q&A, audience questions", end to end against the real stack
// (criterion 10). Alice makes a collection with a multiple-choice question
// and, through the editor, a Q&A slot, starts a session and switches Q&A on.
// Two students on phones, each in a browser context of their own, join and
// ask; the second asks the first one's question in other case, and Alice sees
// it once, asked by 2, live. A student asks another question and withdraws
// it, and it goes from Alice's list. Then Alice switches Q&A off and opens the
// slot (F18b): the students see its prompt and the Q&A panel and no Submit
// button, Alice's item for it says "Q&A open now" and offers only Clear, one
// student asks, and the question shows in "Questions from students" labelled
// "Asked during: <prompt>". Every page reached passes axe, the students' at
// 360px.

const PHONE = { width: 360, height: 740 };
const MCQ_PROMPT = "Which planet is largest?";
const SLOT_PROMPT = "What would you like to ask about week three?";
const SKY = "Why is the sky blue?";
const SKY_OTHER_CASE = "WHY IS THE SKY BLUE?";
const WITHDRAWN = "Is there a quiz next week?";
const IN_SLOT = "Can we go over question four?";
/** Questions reach the instructor through the API's emits to the instructor room: within about a second. */
const LIVE = { timeout: 10_000 };

const nameField = (page: Page) => page.getByRole("textbox", { name: "Your name", exact: true });
const youreIn = (page: Page, name: string) => page.getByText(`You’re in as ${name}`);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** The instructor's switch for Q&A: a switch, or a checkbox. */
const qaSwitch = (page: Page) =>
	page.getByRole("switch", { name: "Let students ask questions" }).or(page.getByRole("checkbox", { name: "Let students ask questions" }));

/** The instructor's list of questions from students. */
const studentQuestions = (page: Page) => page.getByRole("region", { name: "Questions from students" });

/** A student's Q&A panel: its field and its Ask button. */
const questionField = (page: Page) => page.getByRole("textbox", { name: "Your question" });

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

/** Joins by the link and waits for the Q&A panel. */
async function join(student: Page, joinCode: string, name: string) {
	await student.goto(joinPath(joinCode));
	await nameField(student).fill(name);
	await nameField(student).press("Enter");
	await expect(youreIn(student, name)).toBeVisible();
	await expect(student.getByRole("heading", { name: "Ask a question" })).toBeVisible();
	await expect(questionField(student)).toBeVisible();
	await expectPhoneReady(student, "the student's Q&A panel");
}

/** Asks a question from the keyboard and waits for it in the student's own list. */
async function ask(student: Page, text: string) {
	await questionField(student).fill(text);
	await questionField(student).press("Enter");
	await expect(student.getByRole("listitem").filter({ hasText: text })).toHaveCount(1);
	await expect(questionField(student)).toHaveValue("");
	await expectPhoneReady(student, "the student's asked question");
}

/** The list item of a group in a list, by its text. */
const group = (scope: Locator, text: string) => scope.getByRole("listitem").filter({ hasText: text });

test("an instructor switches Q&A on, sees two students' questions grouped live, sees a withdrawal go, and sees a question asked in a Q&A slot in her list of questions, labelled by the slot", async ({ alice, browser }, testInfo) => {
	// Authoring, two phones and several live changes: longer than the default 30 seconds.
	test.setTimeout(120_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Q&A");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, mcq(MCQ_PROMPT, ["Jupiter", "Mars"]));

	// Alice adds a Q&A slot through the editor: its prompt is core's, and it has nothing of its own to fill in.
	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await page.getByRole("button", { name: "Add a question" }).click();
	await page.getByRole("menuitem", { name: "Q&A" }).or(page.getByRole("link", { name: "Q&A" })).or(page.getByRole("option", { name: "Q&A" })).click();
	await expect(page.getByRole("heading", { level: 1, name: "New Q&A slot" })).toBeVisible();
	await page.getByRole("textbox", { name: "Question", exact: true }).fill(SLOT_PROMPT);
	await expectAccessible(page);
	await page.getByRole("button", { name: "Add question" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 2 added.");
	await expectAccessible(page);

	// She starts a session and switches Q&A on, with the limit at its default.
	const session = await alice.startSession(collection.id);
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const qa = page.getByRole("region", { name: "Q&A" });
	await expect(qa).toBeVisible();
	await expect(qaSwitch(page)).not.toBeChecked();
	await expect(page.getByRole("spinbutton", { name: "Questions a minute per student" }).or(page.getByRole("textbox", { name: "Questions a minute per student" }))).toHaveValue("5");
	await expectAccessible(page);
	await qaSwitch(page).click();
	await expect(qaSwitch(page)).toBeChecked();
	await expect(studentQuestions(page)).toBeVisible();
	await expectAccessible(page);

	const firstContext = await phone(browser);
	const secondContext = await phone(browser);
	try {
		const first = await firstContext.newPage();
		const second = await secondContext.newPage();
		await join(first, session.joinCode, "Sam");
		await join(second, session.joinCode, "Kim");

		// Both ask the same question in different case: Alice sees one line, asked by 2, without reloading.
		await ask(first, SKY);
		await expect(group(studentQuestions(page), SKY)).toHaveCount(1, LIVE);
		await ask(second, SKY_OTHER_CASE);
		const sky = studentQuestions(page).getByRole("listitem").filter({ hasText: "Asked by 2 students" });
		await expect(sky).toHaveCount(1, LIVE);
		await expect(sky).toContainText(SKY);
		await expect(studentQuestions(page).getByRole("status")).toHaveText("2 questions", LIVE);
		await expect(studentQuestions(page)).not.toContainText("Sam");
		await expect(studentQuestions(page)).not.toContainText("Kim");
		await expectAccessible(page);

		// The first student asks another and withdraws it: it goes from Alice's list.
		await ask(first, WITHDRAWN);
		await expect(group(studentQuestions(page), WITHDRAWN)).toHaveCount(1, LIVE);
		await first.getByRole("button", { name: `Withdraw: ${WITHDRAWN}` }).click();
		await expect(first.getByRole("listitem").filter({ hasText: WITHDRAWN })).toHaveCount(0);
		await expectPhoneReady(first, "the student's list after withdrawing");
		await expect(group(studentQuestions(page), WITHDRAWN)).toHaveCount(0, LIVE);
		await expect(group(studentQuestions(page), SKY)).toHaveCount(1);
		await expectAccessible(page);

		// Alice switches Q&A off and opens the slot: the students see its prompt and the panel, and no Submit button.
		await qaSwitch(page).click();
		await expect(qaSwitch(page)).not.toBeChecked();
		await page.getByRole("button", { name: "Open question 2" }).click();

		// Her item for it says Q&A is open and offers only Clear: no Close question, Reveal answer or results.
		const slotItem = page.getByRole("listitem").filter({ hasText: SLOT_PROMPT });
		await expect(slotItem).toContainText("Q&A open now");
		await expect(slotItem.getByRole("button")).toHaveCount(1);
		await expect(slotItem.getByRole("button", { name: "Clear question" })).toBeVisible();
		await expect(button(page, "Close question")).toHaveCount(0);
		await expect(button(page, "Reveal answer")).toHaveCount(0);
		await expect(page.getByRole("region", { name: "Results" })).toHaveCount(0);
		// The switch is off and now disabled, with its note, while the slot is on screen.
		await expect(qaSwitch(page)).toBeDisabled();
		await expect(qaSwitch(page)).toHaveAccessibleDescription("Q&A is open for the slot on screen. Questions asked now belong to it.");
		await expectAccessible(page);

		for (const student of [first, second]) {
			await expect(student.getByText(SLOT_PROMPT)).toBeVisible();
			await expect(questionField(student)).toBeVisible();
			await expect(button(student, "Send answer")).toHaveCount(0);
		}
		await expectPhoneReady(second, "the open Q&A slot");

		// The second student asks in the slot: the question joins Alice's one list, labelled by where it was asked.
		await ask(second, IN_SLOT);
		const asked = group(studentQuestions(page), IN_SLOT);
		await expect(asked).toHaveCount(1, LIVE);
		await expect(asked).toContainText(`Asked during: ${SLOT_PROMPT}`);
		await expect(group(studentQuestions(page), SKY)).toHaveCount(1);
		await expect(group(studentQuestions(page), SKY)).not.toContainText("Asked during");
		await expectAccessible(page);

		// She clears the slot: the switch comes back as saved, and the question stays in her list.
		await button(page, "Clear question").click();
		await expect(qaSwitch(page)).toBeEnabled();
		await expect(qaSwitch(page)).not.toBeChecked();
		await expect(group(studentQuestions(page), IN_SLOT)).toContainText(`Asked during: ${SLOT_PROMPT}`);
		await expect(page.getByRole("region", { name: "Results" })).toHaveCount(0);
		await expectAccessible(page);
	} finally {
		await firstContext.close();
		await secondContext.close();
	}
});
