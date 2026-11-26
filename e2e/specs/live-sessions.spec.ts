import { randomUUID } from "node:crypto";
import { JOIN_CODE_ALPHABET, JOIN_CODE_LENGTH, sessionResponseSchema, type Session } from "@engageed/shared";
import type { APIRequestContext, Page } from "@playwright/test";
import { ALICE } from "../env.js";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F6 "live sessions" end to end (rules 23-32): an instructor starts a session
// from a collection page, opens and closes questions, and ends it; a second
// browser signed in as the same instructor follows along without reloading;
// another instructor gets "Session not found.". The fixtures end any live
// session before deleting a collection (rule 33).

const SESSION_PATH = /^\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const JOIN_CODE = new RegExp(`^[${JOIN_CODE_ALPHABET}]{${JOIN_CODE_LENGTH}}$`);

async function storedSession(request: APIRequestContext, id: string): Promise<Session> {
	const response = await request.get(`/api/sessions/${id}`);
	expect(response.status()).toBe(200);
	return sessionResponseSchema.parse(await response.json()).session;
}

/** The list item of the question with this prompt on the session page. */
const questionItem = (page: Page, prompt: string) => page.getByRole("listitem").filter({ hasText: prompt });

/** The "Open" button of the nth question, named for it by number or prompt. */
const openButton = (page: Page, n: number, prompt: string) =>
	page.getByRole("button", { name: new RegExp(`^Open\\b.*(question ${n}\\b|${prompt.replace(/[?+.]/g, "\\$&")})`, "i") });

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

test("an instructor runs a live session while a second browser follows it", async ({ alice, browser }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Live");
	const collection = await alice.createCollection(title);
	const first = await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));
	const second = await alice.createQuestion(collection.id, mcq("Which is a noble gas?", ["Neon", "Nitrogen"]));

	// Start from the collection page.
	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText("Loading the questions…")).toHaveCount(0);
	await page.getByRole("button", { name: "Start session" }).click();
	await expect(page).toHaveURL((url) => SESSION_PATH.test(url.pathname));
	const sessionId = SESSION_PATH.exec(new URL(page.url()).pathname)?.[1] ?? "";
	const session = await storedSession(alice.request, sessionId);
	expect(session).toMatchObject({ collectionId: collection.id, status: "live", currentQuestionId: null });
	expect(session.joinCode).toMatch(JOIN_CODE);

	// The live session page.
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText("Join code")).toBeVisible();
	await expect(page.getByText(session.joinCode, { exact: true })).toBeVisible();
	await expect(page.getByText(/\blive\b/i).first()).toBeVisible();
	await expect(questionItem(page, first.prompt)).toBeVisible();
	await expect(questionItem(page, second.prompt)).toBeVisible();
	await expect(page.getByText("Open now")).toHaveCount(0);
	await expectAccessible(page);

	// Starting again from the collection page goes back to the same session.
	await page.goto(`/collections/${collection.id}`);
	await page.getByRole("button", { name: "Start session" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/sessions/${sessionId}`);
	await expect(page.getByText(session.joinCode, { exact: true })).toBeVisible();

	// A second browser, signed in as the same instructor, at phone width.
	const follower = await browser.newContext({ storageState: ALICE.storageState, viewport: { width: 360, height: 740 } });
	try {
		const other = await follower.newPage();
		await other.goto(`/sessions/${sessionId}`);
		await expect(other.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await expect(other.getByText(session.joinCode, { exact: true })).toBeVisible();
		expect(await scrollsSideways(other), "the session page fits 360px").toBe(false);
		await expectAccessible(other);
		let reloads = 0;
		other.on("load", () => reloads++);

		// Open question 1: both browsers mark it, the second without reloading.
		await openButton(page, 1, first.prompt).click();
		await expect(questionItem(page, first.prompt)).toContainText("Open now");
		await expect(questionItem(other, first.prompt)).toContainText("Open now");
		await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
		expect((await storedSession(alice.request, sessionId)).currentQuestionId).toBe(first.id);
		await expectAccessible(page);

		// Open question 2: the mark moves.
		await openButton(page, 2, second.prompt).click();
		await expect(questionItem(page, second.prompt)).toContainText("Open now");
		await expect(questionItem(page, first.prompt)).not.toContainText("Open now");
		await expect(questionItem(other, second.prompt)).toContainText("Open now");
		await expect(questionItem(other, first.prompt)).not.toContainText("Open now");

		// Close it: it stays on screen, closed (ADR-011). Then clear it off students' screens.
		await page.getByRole("button", { name: "Close question" }).click();
		await expect(page.getByText("Open now")).toHaveCount(0);
		await expect(other.getByText("Open now")).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Close question" })).toHaveCount(0);
		await page.getByRole("button", { name: "Clear question" }).click();
		await expect(page.getByRole("button", { name: "Clear question" })).toHaveCount(0);
		await expect(other.getByRole("button", { name: "Clear question" })).toHaveCount(0);
		expect((await storedSession(alice.request, sessionId)).currentQuestionId).toBeNull();

		// End it, through a confirmation that starts on Cancel.
		await page.getByRole("button", { name: "End session" }).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
		await expectAccessible(page);
		await page.keyboard.press("Escape");
		await expect(dialog).toHaveCount(0);
		expect((await storedSession(alice.request, sessionId)).status).toBe("live");

		await page.getByRole("button", { name: "End session" }).click();
		await dialog.getByRole("button", { name: "End session" }).click();
		await expect(page.getByText("This session has ended.")).toBeVisible();
		for (const name of ["End session", "Close question"]) {
			await expect(page.getByRole("button", { name })).toHaveCount(0);
		}
		await expect(page.getByRole("button", { name: /^Open\b/ })).toHaveCount(0);
		const ended = await storedSession(alice.request, sessionId);
		expect(ended).toMatchObject({ status: "ended", currentQuestionId: null });
		expect(ended.endedAt).not.toBeNull();
		await expectAccessible(page);

		await expect(other.getByText("This session has ended.")).toBeVisible();
		await expect(other.getByRole("button", { name: "End session" })).toHaveCount(0);
		expect(reloads, "the second browser never reloaded").toBe(0);
	} finally {
		await follower.close();
	}
});

test("a collection without questions cannot start a session, and says why", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Empty");
	const collection = await alice.createCollection(title);

	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByText("This collection has no questions yet.")).toBeVisible();
	const start = page.getByRole("button", { name: "Start session" });
	await expect(start).toBeDisabled();
	const describedBy = (await start.getAttribute("aria-describedby")) ?? "";
	expect(describedBy, "the button points to its explanation").not.toBe("");
	await expect(page.locator(`[id="${describedBy.split(/\s+/)[0]}"]`)).toBeVisible();
	await expectAccessible(page);
});

test("another instructor's session looks exactly like one that does not exist", async ({ alice, bob }, testInfo) => {
	const collection = await alice.createCollection(uniqueTitle(testInfo, "Alice's live"));
	await alice.createQuestion(collection.id, mcq("Alice's private question?"));
	// Left live on purpose: the fixtures must end it to delete the collection (rule 33).
	const session = await alice.startSession(collection.id);

	for (const id of [session.id, randomUUID()]) {
		await bob.page.goto(`/sessions/${id}`);
		await expect(bob.page.getByText("Session not found.")).toBeVisible();
		await expect(bob.page.getByText(session.joinCode)).toHaveCount(0);
		await expect(bob.page.getByText("Alice's private question?")).toHaveCount(0);
		await expect(bob.page.getByRole("button", { name: "End session" })).toHaveCount(0);
		await expectAccessible(bob.page);
	}

	const theirs = await bob.request.get(`/api/sessions/${session.id}`);
	const nobodys = await bob.request.get(`/api/sessions/${randomUUID()}`);
	expect(theirs.status()).toBe(404);
	expect(await theirs.text()).toBe(await nobodys.text());
	expect(await storedSession(alice.request, session.id)).toEqual(session);
});
