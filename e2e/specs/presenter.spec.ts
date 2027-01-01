import { INVALID_PRESENTER_CODE, joinPath, PRESENTER_CODE_ALPHABET, PRESENTER_CODE_LENGTH } from "@engageed/shared";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F19 "presenter view" end to end (criterion 13, with 6, 7 and 11): Alice runs
// a session of a multiple-choice question with an explanation. She opens the
// presenter view in a window of her own signed-in browser, which shows how to
// join, and pairs a lecture PC, a browser context that never signs in, with
// the code "Present on another device" gives her; a wrong code gets the one
// sentence first, and the code works only once. She opens the question, a
// student answers on a phone, and the projector counts the answer. She shows
// the results on the projector, which marks nothing correct, then closes the
// question and reveals its answer, which shows "Correct" and the explanation.
// Disconnecting sends the lecture PC back to the pairing form, saying so, and
// its cookie reads nothing after. Every page reached passes axe, the
// projector's in both themes.

const PHONE = { width: 360, height: 740 };
const PROJECTOR = { width: 1280, height: 720 };
const SENT = "Answer sent. You can change it until the question closes.";
const FIELD_LABEL = "Enter the code shown on your screen";
const DISCONNECTED = "This projector was disconnected.";
const SWITCH_NAME = "Show results on the projector";
const PROMPT = "Which planet is largest?";
const EXPLANATION = "Jupiter is more than twice as massive as every other planet put together.";
/** The worker tallies answers in batches: give a count time to arrive. */
const TALLY = { timeout: 20_000 };

/** The presenter code the dialog shows, `K7P4-QXM2`, read from its text: two groups of the code's letters and digits around a dash. */
function presenterCodeIn(text: string): string | undefined {
	const half = PRESENTER_CODE_LENGTH / 2;
	return text
		.split("\n")
		.flatMap((line) => line.split(" "))
		.map((word) => word.trim())
		.find((word) => {
			if (word.length !== PRESENTER_CODE_LENGTH + 1 || word[half] !== "-") {
				return false;
			}
			const letters = word.slice(0, half) + word.slice(half + 1);
			return letters.split("").every((character) => PRESENTER_CODE_ALPHABET.includes(character));
		});
}

/** A browser context that never signs in: the lecture PC, or a student's phone. */
async function signedOut(browser: Browser, viewport = PROJECTOR): Promise<BrowserContext> {
	return browser.newContext({ viewport });
}

/** Checks a projector screen passes axe in its light theme, then in its dark theme, and leaves it light. */
async function expectProjectorAccessible(page: Page) {
	await expect(page.getByRole("button", { name: "Switch to dark theme" })).toBeVisible();
	await expectAccessible(page);
	await page.getByRole("button", { name: "Switch to dark theme" }).click();
	await expect(page.getByRole("button", { name: "Switch to light theme" })).toBeVisible();
	await expectAccessible(page);
	await page.getByRole("button", { name: "Switch to light theme" }).click();
	await expect(page.getByRole("button", { name: "Switch to dark theme" })).toBeVisible();
}

/** Checks the pairing page passes axe with the device set to light, then dark, and leaves it light. */
async function expectPairingPageAccessible(page: Page) {
	for (const scheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme: scheme });
		await expect(page.getByLabel(FIELD_LABEL)).toBeVisible();
		await expectAccessible(page);
	}
	await page.emulateMedia({ colorScheme: "light" });
}

/** Types a code into the pairing form and submits it from the keyboard. */
async function enterCode(page: Page, code: string) {
	const field = page.getByLabel(FIELD_LABEL);
	await field.fill(code);
	await field.press("Enter");
}

/** The join screen: where to join, the code and its QR code. */
async function expectJoinScreen(page: Page, joinCode: string, host: string) {
	await expect(page.getByRole("heading", { level: 1, name: `Join at ${host}/join` })).toBeVisible();
	await expect(page.getByText(joinCode, { exact: true }).first()).toBeVisible();
	await expect(page.getByRole("img", { name: "QR code of the join link" })).toBeVisible();
}

/** The open dialog on a page. */
const dialogOf = (page: Page): Locator => page.getByRole("dialog");

test("a paired projector follows a live question to its revealed answer, and is disconnected", async ({ alice, browser }, testInfo) => {
	// Three browsers, a worker tally, reveal and disconnect: longer than the default 30 seconds.
	test.setTimeout(150_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Presenter");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, { ...mcq(PROMPT, ["Jupiter", "Mars"]), explanation: EXPLANATION });
	const session = await alice.startSession(collection.id);

	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const host = new URL(page.url()).host;
	await expect(page.getByRole("button", { name: "Disconnect projectors", exact: false })).toHaveCount(0);

	// The presenter view in a window of Alice's own signed-in browser shows how to join.
	const popupOpened = page.waitForEvent("popup");
	await page.getByRole("link", { name: "Open presenter view" }).or(page.getByRole("button", { name: "Open presenter view" })).click();
	const ownWindow = await popupOpened;
	await expect(ownWindow).toHaveURL((url) => url.pathname === `/sessions/${session.id}/present`);
	await expectJoinScreen(ownWindow, session.joinCode, host);
	await expectProjectorAccessible(ownWindow);

	// "Present on another device" gives a code, the address to enter it at and the time left.
	await page.getByRole("button", { name: "Present on another device" }).click();
	const pairing = dialogOf(page);
	await expect(pairing).toBeVisible();
	await expect(pairing).toContainText(`${host}/present`);
	await expect.poll(async () => presenterCodeIn(await pairing.innerText()), { message: "the dialog shows a code" }).toBeDefined();
	const code = presenterCodeIn(await pairing.innerText()) ?? "";
	await expectAccessible(page);

	const lecturePc = await signedOut(browser);
	const otherPc = await signedOut(browser);
	const phone = await signedOut(browser, PHONE);
	try {
		// The lecture PC, never signed in: the pairing form, then a wrong code gets the one sentence.
		const projector = await lecturePc.newPage();
		await projector.goto("/present");
		await expect(projector.getByRole("heading", { level: 1 })).toBeVisible();
		await expectPairingPageAccessible(projector);

		await enterCode(projector, "ZZZZ-ZZZZ");
		await expect(projector.getByRole("alert")).toContainText(INVALID_PRESENTER_CODE);
		await expectAccessible(projector);

		// The right code, typed in lower case: the projector shows how to join.
		await enterCode(projector, code.toLowerCase());
		await expectJoinScreen(projector, session.joinCode, host);
		await expect(projector.getByLabel(FIELD_LABEL)).toHaveCount(0);
		await expectProjectorAccessible(projector);

		// The code worked once: another PC entering it gets the same sentence.
		const other = await otherPc.newPage();
		await other.goto("/present");
		await enterCode(other, code);
		await expect(other.getByRole("alert")).toContainText(INVALID_PRESENTER_CODE);

		// Closing the dialog counts the paired projector.
		await pairing.getByRole("button", { name: "Close" }).click();
		await expect(pairing).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Disconnect projectors (1)" })).toBeVisible();

		// Alice opens the question: the projector shows it as students see it, and no answers yet.
		await page.getByRole("button", { name: "Open question 1" }).click();
		await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
		await expect(projector.getByRole("heading", { level: 1, name: "Question 1" })).toBeVisible();
		await expect(projector.getByText(PROMPT)).toBeVisible();
		await expect(projector.getByText("0 answers")).toBeVisible();
		await expectProjectorAccessible(projector);

		// A student answers on a phone, and the projector counts it.
		const student = await phone.newPage();
		await student.goto(joinPath(session.joinCode));
		const nameField = student.getByRole("textbox", { name: "Your name", exact: false });
		await nameField.fill("Sam Student");
		await nameField.press("Enter");
		await student.getByRole("radio", { name: "Jupiter" }).check();
		await student.getByRole("button", { name: "Send answer" }).click();
		await expect(student.getByText(SENT)).toBeVisible();
		await expect(projector.getByText("1 answer", { exact: true })).toBeVisible(TALLY);
		await expect(projector.locator("body")).not.toContainText("Sam Student");

		// Results on the projector mark nothing correct before the reveal.
		await page.getByLabel(SWITCH_NAME).check();
		await expect(projector.getByText("100%").first()).toBeVisible(TALLY);
		await expect(projector.locator("body")).not.toContainText("Correct");
		await expect(projector.locator("body")).not.toContainText(EXPLANATION);
		await expectProjectorAccessible(projector);

		// Closing and revealing: "Correct" and the explanation.
		await page.getByRole("button", { name: "Close question" }).click();
		await expect(projector.getByText("Answers closed")).toBeVisible();
		await page.getByRole("button", { name: "Reveal answer" }).click();
		await expect(projector.getByText("Correct").first()).toBeVisible();
		await expect(projector.getByText(EXPLANATION)).toBeVisible();
		await expect(projector.locator("body")).not.toContainText("Sam Student");
		await expectProjectorAccessible(projector);

		// Disconnecting, through a confirmation, sends the projector back to the form at once.
		await page.getByRole("button", { name: "Disconnect projectors (1)" }).click();
		const confirm = dialogOf(page);
		await expect(confirm).toBeVisible();
		await expectAccessible(page);
		await confirm.getByRole("button", { name: "Disconnect", exact: false }).click();
		await expect(confirm).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Disconnect projectors", exact: false })).toHaveCount(0);

		await expect(projector.getByLabel(FIELD_LABEL)).toBeVisible();
		await expect(projector.getByText(DISCONNECTED)).toBeVisible();
		await expect(projector.getByText(PROMPT)).toHaveCount(0);
		await expectPairingPageAccessible(projector);

		// Its old cookie reads nothing now, and a reload shows the form.
		const screen = await lecturePc.request.get("/api/presenters/me/screen");
		expect(screen.status()).toBe(401);
		await projector.reload();
		await expect(projector.getByLabel(FIELD_LABEL)).toBeVisible();
		await expect(projector.getByText(PROMPT)).toHaveCount(0);

		// Alice's own window is not paired, and still follows the session.
		await expect(ownWindow.getByText(EXPLANATION)).toBeVisible();
	} finally {
		await lecturePc.close();
		await otherPc.close();
		await phone.close();
	}
});

test("a paired projector says when the session ends, and reads nothing more", async ({ alice, browser }, testInfo) => {
	test.setTimeout(90_000);
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Presenter end");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, mcq(PROMPT, ["Jupiter", "Mars"]));
	const session = await alice.startSession(collection.id);

	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const host = new URL(page.url()).host;
	await page.getByRole("button", { name: "Present on another device" }).click();
	const pairing = dialogOf(page);
	await expect.poll(async () => presenterCodeIn(await pairing.innerText()), { message: "the dialog shows a code" }).toBeDefined();
	const code = presenterCodeIn(await pairing.innerText()) ?? "";
	await pairing.getByRole("button", { name: "Close" }).click();

	const lecturePc = await signedOut(browser);
	try {
		const projector = await lecturePc.newPage();
		await projector.goto("/present");
		await enterCode(projector, code);
		await expectJoinScreen(projector, session.joinCode, host);

		await page.getByRole("button", { name: "End session" }).click();
		await dialogOf(page).getByRole("button", { name: "End session" }).click();
		await expect(page.getByText("This session has ended.")).toBeVisible();

		await expect(projector.getByText("This session has ended")).toBeVisible();
		await expect(projector.getByText(session.joinCode, { exact: true })).toHaveCount(0);
		await expectProjectorAccessible(projector);
	} finally {
		await lecturePc.close();
	}
});
