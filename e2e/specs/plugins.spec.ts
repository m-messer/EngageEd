import { joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F14 "freeze plugin contract v1", criterion B8, end to end against the real
// stack. A question type's student components are fetched by its plugin's
// `loadStudentComponents()` (ADR-015), so the student's page fetches every
// installed type's student code right after the student joins, and nothing
// while a question opens over a busy lecture hall's wifi. Alice starts a session of a collection with a
// multiple-choice question and a maths expression question. A student on a
// phone, in a browser context of their own, joins: scripts load after the
// join. Alice opens the multiple-choice question, then the maths expression
// question, and the student's page fetches no script between Alice's click
// and the question appearing, either time. Every page reached passes axe.

const PHONE = { width: 360, height: 740 };
const MCQ_PROMPT = "Which planet is largest?";
/** No maths in the prompt, so the only maths on the student's page is the type's own. */
const MATHS_PROMPT = "Simplify x plus x.";

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

/** A student's phone: a browser context of its own, never signed in. */
async function phone(browser: Browser): Promise<BrowserContext> {
	return browser.newContext({ viewport: PHONE });
}

/** Checks a student's page fits 360px and passes axe. */
async function expectPhoneReady(page: Page, what: string) {
	expect(await scrollsSideways(page), `${what} fits 360px`).toBe(false);
	await expectAccessible(page);
}

/** The URL of every script a page requests, from now on, in order. */
function recordScripts(page: Page): string[] {
	const scripts: string[] = [];
	page.on("request", (request) => {
		if (request.resourceType() === "script") {
			scripts.push(request.url());
		}
	});
	return scripts;
}

/** Waits until the page has requested no new script for a second. */
async function scriptsSettle(scripts: string[], what: string) {
	let seen = -1;
	await expect
		.poll(() => {
			const stable = scripts.length === seen;
			seen = scripts.length;
			return stable;
		}, { message: `${what}: the page stops fetching scripts`, intervals: [1000], timeout: 20_000 })
		.toBe(true);
}

test("a student's page loads every question type's code on joining, and none while each question opens", async ({ alice, browser }, testInfo) => {
	// Two questions, one checked on save, and a phone: longer than the default 30 seconds.
	test.setTimeout(120_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Plugins");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, mcq(MCQ_PROMPT, ["Jupiter", "Mars"]));
	await alice.createQuestion(collection.id, { type: "io.github.m-messer.engageed.maths-expression", prompt: MATHS_PROMPT, content: { acceptedAnswers: ["2x"] } });
	const session = await alice.startSession(collection.id);

	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expectAccessible(page);

	const context = await phone(browser);
	try {
		const student = await context.newPage();
		await student.goto(joinPath(session.joinCode));
		await expect(nameField(student)).toBeVisible();
		await expectPhoneReady(student, "the join form");

		// The student joins: the question types' code loads now, before any question opens.
		const scripts = recordScripts(student);
		await nameField(student).fill("Sam Student");
		await nameField(student).press("Enter");
		await expect(youreIn(student, "Sam Student")).toBeVisible();
		await expect.poll(() => scripts.length, { message: "the question types' code loads after joining", timeout: 20_000 }).toBeGreaterThan(0);
		await scriptsSettle(scripts, "after joining");
		await expectPhoneReady(student, "the waiting view");

		// Alice opens the multiple-choice question: it appears on the phone with nothing fetched.
		const beforeMcq = scripts.length;
		await page.getByRole("button", { name: "Open question 1" }).click();
		await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
		await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
		await expect(student.getByText(MCQ_PROMPT)).toBeVisible();
		await expect(student.getByRole("radio", { name: "Jupiter" })).toBeVisible();
		await expect(student.getByRole("radio", { name: "Mars" })).toBeVisible();
		expect(scripts.slice(beforeMcq), "scripts fetched while the multiple-choice question appeared").toEqual([]);
		await expectPhoneReady(student, "the multiple-choice question");
		await expectAccessible(page);

		// Then the maths expression question: its maths input appears with nothing fetched either.
		const beforeMaths = scripts.length;
		await page.getByRole("button", { name: "Open question 2" }).click();
		await expect(student.getByText(MATHS_PROMPT)).toBeVisible();
		await expect(student.locator("math-field")).toBeVisible();
		await expect(student.getByLabel(MATHS_PROMPT).first()).toBeVisible();
		expect(scripts.slice(beforeMaths), "scripts fetched while the maths expression question appeared").toEqual([]);
		await expectPhoneReady(student, "the maths expression question");
		await expectAccessible(page);
	} finally {
		await context.close();
	}
});
