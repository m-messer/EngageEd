import { joinPath, questionResultsResponseSchema } from "@engageed/shared";
import { type McqResults, mcqQuestionSchema, mcqResultsSchema } from "@engageed/plugin-mcq";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F17 "session history" end to end (criteria 7, 8 and 9): Alice runs a session
// in which a student answers two questions and ends it. She then edits the
// first question and deletes the second. From the collection page's "Past
// sessions" she opens the review, which lists both questions as the session
// showed them (the edited one with its original prompt, the deleted one marked
// "Deleted from the collection"), and opening each shows its results. No
// student name appears. The collection page and the review page pass axe.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
/** A session's review page: /sessions/<id>/review. */
const isReviewPath = (pathname: string) => pathname.startsWith("/sessions/") && pathname.endsWith("/review");
/** The worker tallies answers in batches: give a count time to arrive. */
const TALLY = { timeout: 20_000 };
const STUDENT_NAME = "Sam Student";

/** The "Open" button of the nth question on the live session page, named for it by number or prompt. */
const openButton = (page: Page, number: number, prompt: string) =>
	page.getByRole("button", { name: new RegExp(`^Open\\b.*(question ${number}\\b|${prompt.replace(/[?+.]/g, "\\$&")})`, "i") });

/** A question's panel on the review page: its title button, found by its number. */
const panelButton = (page: Page, number: number) => page.getByRole("button", { name: new RegExp(`Question ${number}\\b`) });

async function responseCount(request: APIRequestContext, sessionId: string, questionId: string): Promise<number> {
	const response = await request.get(`/api/sessions/${sessionId}/questions/${questionId}/results`);
	expect(response.status(), await response.text()).toBe(200);
	const results: McqResults = mcqResultsSchema.parse(questionResultsResponseSchema.parse(await response.json()).results);
	return results.responseCount;
}

test("a past session's review shows what it showed, with results, after an edit and a delete", async ({ alice, browser }, testInfo) => {
	// One session, a phone, two answers, an edit, a delete and a review: longer than the default 30 seconds.
	test.setTimeout(120_000);
	const { page, request } = alice;
	const title = uniqueTitle(testInfo, "History");
	const collection = await alice.createCollection(title);
	const planets = mcqQuestionSchema.parse(await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"])));
	const colours = mcqQuestionSchema.parse(await alice.createQuestion(collection.id, mcq("Pick a colour", ["Red", "Green"])));

	// Before any session, the collection page says there is nothing to look back on.
	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByRole("heading", { level: 2, name: "Past sessions" })).toBeVisible();
	await expect(page.getByText("No sessions yet.")).toBeVisible();

	// The session: the student answers Mars to the first question and Green to the second.
	const session = await alice.startSession(collection.id);
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const context = await browser.newContext({ viewport: PHONE });
	try {
		const student = await context.newPage();
		await student.goto(joinPath(session.joinCode));
		await student.getByRole("textbox", { name: /name/i }).fill(STUDENT_NAME);
		await student.getByRole("textbox", { name: /name/i }).press("Enter");
		await expect(student.getByText(new RegExp(`You[’']re in as ${STUDENT_NAME}`))).toBeVisible();

		await openButton(page, 1, planets.prompt).click();
		await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
		await expect(student.getByText(planets.prompt)).toBeVisible();
		await student.getByRole("radio", { name: "Mars" }).check();
		await student.getByRole("button", { name: /^Send answer$/ }).click();
		await expect(student.getByText(SENT)).toBeVisible();
		await expect.poll(async () => responseCount(request, session.id, planets.id), TALLY).toBe(1);

		await openButton(page, 2, colours.prompt).click();
		await expect(student.getByText(colours.prompt)).toBeVisible();
		await student.getByRole("radio", { name: "Green" }).check();
		await student.getByRole("button", { name: /^Send answer$/ }).click();
		await expect(student.getByText(SENT)).toBeVisible();
		await expect.poll(async () => responseCount(request, session.id, colours.id), TALLY).toBe(1);
	} finally {
		await context.close();
	}

	// End it from its page, and see the way to the review once it has ended.
	await page.getByRole("button", { name: "End session" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await dialog.getByRole("button", { name: "End session" }).click();
	await expect(page.getByText("This session has ended.")).toBeVisible();
	await expect(page.getByRole("link", { name: /review/i })).toBeVisible();

	// Afterwards the first question is edited and the second deleted.
	const edit = await request.put(`/api/collections/${collection.id}/questions/${planets.id}`, {
		data: {
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Which planet is the very largest?",
			content: { options: planets.content.options.map(({ id, text, correct }) => ({ id, text, correct })) },
		},
	});
	expect(edit.status(), await edit.text()).toBe(200);
	const removal = await request.delete(`/api/collections/${collection.id}/questions/${colours.id}`, { data: {} });
	expect(removal.status(), await removal.text()).toBe(204);

	// The collection page lists the session and opens its review.
	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const past = page.getByRole("region", { name: "Past sessions" });
	await expect(past.getByText("1 student", { exact: false })).toBeVisible();
	await expect(past.getByText("2 questions shown")).toBeVisible();
	await expect(past.getByText("No sessions yet.")).toHaveCount(0);
	await expectAccessible(page);
	await past.getByRole("link").first().click();
	await expect(page).toHaveURL((url) => isReviewPath(url.pathname));

	// The review: both questions as the session showed them, with the answers counted and no names.
	await expect(page.getByRole("heading", { level: 1, name: new RegExp(title) })).toBeVisible();
	await expect(page.getByText("Which planet is largest?")).toBeVisible();
	await expect(panelButton(page, 1)).toContainText("1 answer");
	await expect(page.getByText(colours.prompt)).toBeVisible();
	await expect(panelButton(page, 2)).toContainText("Deleted from the collection");
	await expect(panelButton(page, 1)).not.toContainText("Deleted from the collection");
	await expect(page.getByText("Which planet is the very largest?")).toHaveCount(0);
	await expect(page.getByText(STUDENT_NAME)).toHaveCount(0);
	await expect(page.getByRole("link", { name: "Back to collection" })).toBeVisible();
	await expectAccessible(page);

	// The instructor can list them in the collection's order instead: here the same, as nothing was reordered.
	const order = page.getByRole("radiogroup");
	await order.getByRole("radio", { name: "Collection order" }).check();
	await expect(page.getByText("Which planet is largest?")).toBeVisible();
	await expect(panelButton(page, 1)).toContainText("1 answer");
	await expect(panelButton(page, 2)).toContainText("Deleted from the collection");
	await order.getByRole("radio", { name: "Order shown" }).check();
	await expect(panelButton(page, 2)).toContainText("Deleted from the collection");

	// Opening each question shows its results, the edited one against the options its student saw.
	await panelButton(page, 1).click();
	await expect(panelButton(page, 1)).toHaveAttribute("aria-expanded", "true");
	await expect(page.getByRole("progressbar", { name: /Mars.*1 \(100%\)/ })).toBeVisible(TALLY);
	await expect(page.getByRole("progressbar", { name: /Jupiter.*0 \(0%\)/ })).toBeVisible();
	await panelButton(page, 2).click();
	await expect(page.getByRole("progressbar", { name: /Green.*1 \(100%\)/ })).toBeVisible(TALLY);
	await expect(page.getByRole("button", { name: /Close question|Clear question|End session|Reveal answer/ })).toHaveCount(0);
	await expect(page.getByText(STUDENT_NAME)).toHaveCount(0);
	await expectAccessible(page);

	// The way back leads to the collection.
	await page.getByRole("link", { name: "Back to collection" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
});
