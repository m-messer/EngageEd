import { JOIN_CODE_ALPHABET, JOIN_CODE_LENGTH, joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F7 "student join" end to end (web criteria 12-15 and 17; the QR code of
// criterion 16 is in join-qr.spec.ts): students on phones, in
// browser contexts of their own with no sign-in, join through /join with the
// code or straight through the link, keep their identity across a reload,
// and see the session end live. A bad code shows the API's error.

const JOIN_CODE = new RegExp(`^[${JOIN_CODE_ALPHABET}]{${JOIN_CODE_LENGTH}}$`);
const NO_LIVE_SESSION = "No live session has that join code.";
const PHONE = { width: 360, height: 740 };

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

const codeField = (page: Page) => page.getByRole("textbox", { name: /join code/i });
const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const joinButton = (page: Page) => page.getByRole("button", { name: /^Join\b/i });
const youreIn = (page: Page, name: string) => page.getByText(new RegExp(`You[’']re in as ${name}`));

/** A student's phone: a browser context of its own, never signed in. */
async function phone(browser: Browser, colorScheme: "light" | "dark" = "light"): Promise<BrowserContext> {
	return browser.newContext({ viewport: PHONE, colorScheme });
}

/** Checks a page fits the phone's width and passes axe. */
async function expectPhoneReady(page: Page, what: string) {
	expect(await scrollsSideways(page), `${what} fits 360px`).toBe(false);
	await expectAccessible(page);
}

test("students join a live session by code and by link, keep their name on reload, and see it end", async ({
	alice,
	browser,
}, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Join");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));
	const session = await alice.startSession(collection.id);
	expect(session.joinCode).toMatch(JOIN_CODE);
	const link = joinPath(session.joinCode);

	// The instructor's page shows the join code.
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText(session.joinCode, { exact: true })).toBeVisible();
	await expectAccessible(page);

	const first = await phone(browser);
	const second = await phone(browser);
	try {
		// A student starts from the sign-in page and follows its link to /join.
		const student = await first.newPage();
		await student.goto("/");
		await student.getByRole("link", { name: /join/i }).click();
		await expect(student).toHaveURL((url) => url.pathname === "/join");
		await expect(codeField(student)).toBeVisible();
		await expect(nameField(student)).toBeVisible();
		await expectPhoneReady(student, "the join page");

		// A bad code: the API's error, and the name is kept.
		await codeField(student).fill("ZZZZZZ");
		await nameField(student).fill("Sam Student");
		await joinButton(student).click();
		await expect(student.getByText(NO_LIVE_SESSION)).toBeVisible();
		await expect(nameField(student)).toHaveValue("Sam Student");
		await expectPhoneReady(student, "the join page with an error");

		// The right code, typed in lower case, entered from the keyboard.
		await codeField(student).fill(session.joinCode.toLowerCase());
		await nameField(student).press("Enter");
		await expect(youreIn(student, "Sam Student")).toBeVisible();
		await expect(student.getByText(/wait/i).first()).toBeVisible();
		await expect(nameField(student)).toHaveCount(0);
		await expect(student).toHaveURL((url) => url.pathname === link);
		await expectPhoneReady(student, "the waiting view");

		// A reload keeps the same identity, without the form.
		await student.reload();
		await expect(youreIn(student, "Sam Student")).toBeVisible();
		await expect(nameField(student)).toHaveCount(0);
		await expect(joinButton(student)).toHaveCount(0);
		await expectPhoneReady(student, "the waiting view after a reload");

		// A second student follows the link straight to the session: only the name is asked.
		const other = await second.newPage();
		await other.goto(link);
		await expect(other.getByText(session.joinCode).first()).toBeVisible();
		await expect(codeField(other)).toHaveCount(0);
		await expect(nameField(other)).toBeVisible();
		await expectPhoneReady(other, "the join link's page");
		await nameField(other).fill("Kim");
		await joinButton(other).click();
		await expect(youreIn(other, "Kim")).toBeVisible();
		await expectPhoneReady(other, "the second student's waiting view");

		// The instructor ends the session; both phones say so without reloading.
		let reloads = 0;
		student.on("load", () => reloads++);
		other.on("load", () => reloads++);
		await page.getByRole("button", { name: "End session" }).click();
		await page.getByRole("dialog").getByRole("button", { name: "End session" }).click();
		await expect(page.getByText("This session has ended.")).toBeVisible();

		for (const phonePage of [student, other]) {
			const ended = phonePage.getByText(/has ended/i).first();
			await expect(ended).toBeVisible();
			const live = ended.locator("xpath=ancestor-or-self::*[@aria-live='polite' or @aria-live='assertive' or @role='status' or @role='alert']");
			await expect(live.first(), "said in a live region").toBeAttached();
			await expectPhoneReady(phonePage, "the ended view");
		}
		expect(reloads, "the phones never reloaded").toBe(0);
	} finally {
		await first.close();
		await second.close();
	}

	// The ended session's link no longer joins.
	const late = await phone(browser);
	try {
		const student = await late.newPage();
		await student.goto(link);
		await nameField(student).fill("Late");
		await joinButton(student).click();
		await expect(student.getByText(NO_LIVE_SESSION)).toBeVisible();
		await expect(nameField(student)).toHaveValue("Late");
		await expectPhoneReady(student, "the ended link's page");
	} finally {
		await late.close();
	}
});

test("in a dark colour scheme the join pages pass axe", async ({ alice, browser }, testInfo) => {
	const collection = await alice.createCollection(uniqueTitle(testInfo, "Join dark"));
	await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));
	const session = await alice.startSession(collection.id);

	const context = await phone(browser, "dark");
	try {
		const student = await context.newPage();
		for (const path of ["/join", `/join/${session.joinCode}`]) {
			await student.goto(path);
			await expect(nameField(student)).toBeVisible();
			await expectPhoneReady(student, `${path} in the dark theme`);
		}
		await nameField(student).fill("Dee");
		await joinButton(student).click();
		await expect(youreIn(student, "Dee")).toBeVisible();
		await expectPhoneReady(student, "the waiting view in the dark theme");
	} finally {
		await context.close();
	}
});
