import { JOIN_CODE_ALPHABET, JOIN_CODE_LENGTH, joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F7 "student join" end to end (web criteria 12-17): an instructor's live
// session page shows a QR code and the join link; students on phones, in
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

/**
 * The lightest and darkest relative luminance in a screenshot of the element,
 * and the luminance of its top-left pixel, decoded in the page.
 */
async function luminance(page: Page, element: Locator): Promise<{ min: number; max: number; corner: number }> {
	const png = (await element.screenshot()).toString("base64");
	// A string, as the other specs pass to evaluate: this workspace has no DOM types.
	return page.evaluate<{ min: number; max: number; corner: number }>(`(async () => {
		const image = new Image();
		image.src = "data:image/png;base64,${png}";
		await image.decode();
		const canvas = document.createElement("canvas");
		canvas.width = image.naturalWidth;
		canvas.height = image.naturalHeight;
		const context = canvas.getContext("2d");
		context.drawImage(image, 0, 0);
		const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
		const channel = (value) => {
			const c = value / 255;
			return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		};
		const at = (i) => 0.2126 * channel(pixels[i]) + 0.7152 * channel(pixels[i + 1]) + 0.0722 * channel(pixels[i + 2]);
		let min = 1;
		let max = 0;
		for (let i = 0; i < pixels.length; i += 4) {
			const l = at(i);
			if (l < min) min = l;
			if (l > max) max = l;
		}
		return { min, max, corner: at(0) };
	})()`);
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

	// The instructor's page: the join code, a QR code for the link and the link as text.
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText(session.joinCode, { exact: true })).toBeVisible();
	const absoluteJoinUrl = new URL(link, page.url()).href;
	await expect(page.getByRole("img", { name: /QR code.*join|join.*QR code/i })).toBeVisible();
	await expect(page.getByText(absoluteJoinUrl)).toBeVisible();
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
		await expect(page.getByRole("img", { name: /QR code/i })).toHaveCount(0);
		await expect(page.getByText(absoluteJoinUrl)).toHaveCount(0);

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

test("in a dark colour scheme the join pages pass axe and the QR code stays dark on light", async ({ alice, browser }, testInfo) => {
	const collection = await alice.createCollection(uniqueTitle(testInfo, "Join dark"));
	await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));
	const session = await alice.startSession(collection.id);

	for (const scheme of ["light", "dark"] as const) {
		await alice.page.emulateMedia({ colorScheme: scheme });
		await alice.page.goto(`/sessions/${session.id}`);
		const qr = alice.page.getByRole("img", { name: /QR code/i });
		await expect(qr).toBeVisible();
		const { min, max, corner } = await luminance(alice.page, qr);
		expect(corner, `${scheme}: the quiet zone is light`).toBeGreaterThan(0.8);
		expect(max, `${scheme}: light modules`).toBeGreaterThan(0.8);
		expect(min, `${scheme}: dark modules`).toBeLessThan(0.05);
	}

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
