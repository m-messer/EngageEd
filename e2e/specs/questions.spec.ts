import { questionListResponseSchema } from "@engageed/shared";
import { MCQ_MAX_OPTIONS, MCQ_MIN_OPTIONS, type McqQuestion } from "@engageed/plugin-mcq";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";

/** The questions the API holds for a collection, in order. */
/** The collection's questions, every one multiple choice here. */
async function storedQuestions(request: APIRequestContext, collectionId: string): Promise<McqQuestion[]> {
	const response = await request.get(`/api/collections/${collectionId}/questions`);
	expect(response.status()).toBe(200);
	return questionListResponseSchema.parse(await response.json()).questions as McqQuestion[];
}

/** Opens a collection page and waits for its question list (or empty state) to load. */
async function openCollection(page: Page, collectionId: string, title: string) {
	await page.goto(`/collections/${collectionId}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByRole("heading", { level: 2, name: "Questions" })).toBeVisible();
	await expect(page.getByText("Loading the questions…")).toHaveCount(0);
}

const promptField = (page: Page) => page.getByRole("textbox", { name: "Question", exact: true });
const optionField = (page: Page, n: number) => page.getByRole("textbox", { name: `Option ${n}`, exact: true });
/** Every option's text field. */
const optionFields = (page: Page) => page.getByRole("textbox", { name: /^Option \d+$/ });
const correctBox = (page: Page, n: number) => page.getByRole("checkbox", { name: `Option ${n} is correct`, exact: true });
const removeButton = (page: Page, n: number) => page.getByRole("button", { name: `Remove option ${n}`, exact: true });

/** One question's card in the list, found by its "Question n" heading. */
const questionCard = (page: Page, n: number) =>
	page.getByRole("listitem").filter({ has: page.getByRole("heading", { level: 3, name: `Question ${n}`, exact: true }) });

/** Opens the new-question editor from a collection page and waits for its form. */
async function openNewEditor(page: Page, collectionId: string) {
	// With more than one question type, Add a question opens a menu of them.
	await page.getByRole("button", { name: "Add a question" }).click();
	await page.getByRole("link", { name: "Multiple choice", exact: true }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collectionId}/questions/new`);
	await expect(page.getByRole("heading", { level: 1, name: "New multiple-choice question" })).toBeVisible();
	await expect(promptField(page)).toBeVisible();
	await expect(optionField(page, MCQ_MIN_OPTIONS)).toBeVisible();
}

test("add, reopen, edit and delete a multiple-choice question", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo);
	const collection = await alice.createCollection(title);
	await openCollection(page, collection.id, title);
	await expect(page.getByText("This collection has no questions yet.")).toBeVisible();

	// Add
	await openNewEditor(page, collection.id);
	await expect(page).toHaveTitle("New multiple-choice question – EngageEd");
	await expect(optionField(page, 1)).toHaveValue("");
	await expect(optionField(page, 2)).toHaveValue("");
	await expectAccessible(page);

	await promptField(page).fill("Which planet is largest?");
	await optionField(page, 1).fill("Mars");
	await optionField(page, 2).fill("Jupiter");
	await page.getByRole("button", { name: "Add option" }).click();
	await expect(optionField(page, 3)).toBeFocused();
	await optionField(page, 3).fill("Venus");
	await correctBox(page, 2).check();
	await expect(correctBox(page, 1)).not.toBeChecked();
	await page.getByRole("button", { name: "Add question" }).click();

	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 1 added.");
	const heading = page.getByRole("heading", { level: 3, name: "Question 1", exact: true });
	await expect(heading).toBeFocused();
	const card = questionCard(page, 1);
	await expect(card.getByText("Which planet is largest?")).toBeVisible();
	await expect(card.getByText("Multiple choice")).toBeVisible();
	const options = card.getByRole("list", { name: "Options" }).getByRole("listitem");
	await expect(options).toHaveText(["Mars", "Correct:Jupiter", "Venus"]);
	await expectAccessible(page);

	let stored = await storedQuestions(alice.request, collection.id);
	expect(stored).toHaveLength(1);
	expect(stored[0]).toMatchObject({
		type: "io.github.m-messer.engageed.mcq",
		prompt: "Which planet is largest?",
		content: {
			options: [
				{ text: "Mars", correct: false },
				{ text: "Jupiter", correct: true },
				{ text: "Venus", correct: false },
			],
		},
	});
	const questionId = stored[0].id;
	const optionIds = stored[0].content.options.map((option) => option.id);

	// Reopen: the editor shows what was saved.
	await card.getByRole("link", { name: "Edit question 1" }).click();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/${questionId}`);
	await expect(page.getByRole("heading", { level: 1, name: "Edit question 1" })).toBeVisible();
	await expect(promptField(page)).toHaveValue("Which planet is largest?");
	await expect(optionField(page, 1)).toHaveValue("Mars");
	await expect(optionField(page, 2)).toHaveValue("Jupiter");
	await expect(optionField(page, 3)).toHaveValue("Venus");
	await expect(correctBox(page, 1)).not.toBeChecked();
	await expect(correctBox(page, 2)).toBeChecked();
	await expect(correctBox(page, 3)).not.toBeChecked();
	await expectAccessible(page);

	// Edit: new prompt, a different correct option, one option fewer.
	await promptField(page).fill("Which planet is smallest?");
	await optionField(page, 1).fill("Mercury");
	await correctBox(page, 1).check();
	await correctBox(page, 2).uncheck();
	await removeButton(page, 3).click();
	await expect(optionField(page, 3)).toHaveCount(0);
	await expect(page.getByRole("status").filter({ hasText: "Option 3 removed. 2 options left." })).toBeAttached();
	await page.getByRole("button", { name: "Save changes" }).click();

	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 1 saved.");
	await expect(heading).toBeFocused();
	await expect(card.getByText("Which planet is smallest?")).toBeVisible();
	await expect(card.getByText("Which planet is largest?")).toHaveCount(0);
	await expect(options).toHaveText(["Correct:Mercury", "Jupiter"]);

	stored = await storedQuestions(alice.request, collection.id);
	expect(stored).toHaveLength(1);
	expect(stored[0]).toMatchObject({
		id: questionId,
		prompt: "Which planet is smallest?",
		content: {
			// Kept options keep their ids, so students' answers still point at them.
			options: [
				{ id: optionIds[0], text: "Mercury", correct: true },
				{ id: optionIds[1], text: "Jupiter", correct: false },
			],
		},
	});

	// Delete: Cancel first, then confirm.
	const deleteButton = card.getByRole("button", { name: "Delete question 1" });
	await deleteButton.click();
	const dialog = page.getByRole("dialog", { name: "Delete question 1, “Which planet is smallest?”?" });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await expectAccessible(page);
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	await expect(deleteButton).toBeFocused();
	await expect(heading).toBeVisible();

	await deleteButton.click();
	await dialog.getByRole("button", { name: "Delete", exact: true }).click();

	await expect(dialog).toBeHidden();
	await expect(page.getByRole("status")).toHaveText("Deleted question 1.");
	await expect(heading).toHaveCount(0);
	await expect(page.getByText("This collection has no questions yet.")).toBeVisible();
	// No question took its place, so focus goes to the add button.
	await expect(page.getByRole("button", { name: "Add a question" })).toBeFocused();
	expect(await storedQuestions(alice.request, collection.id)).toEqual([]);
});

test("an empty or blank prompt is refused with the shared schema's message", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo);
	const collection = await alice.createCollection(title);
	await openCollection(page, collection.id, title);
	await openNewEditor(page, collection.id);

	await optionField(page, 1).fill("Yes");
	await optionField(page, 2).fill("No");
	await page.getByRole("button", { name: "Add question" }).click();

	await expect(promptField(page)).toHaveAccessibleDescription(/You must enter the question\./);
	await expect(page.getByText("You must enter the question.")).toBeVisible();
	// Focus goes to the first invalid field and nothing is sent.
	await expect(promptField(page)).toBeFocused();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/new`);
	await expectAccessible(page);

	await promptField(page).fill(" \n  ");
	await page.getByRole("button", { name: "Add question" }).click();
	await expect(page.getByText("You must enter the question.")).toBeVisible();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/new`);

	expect(await storedQuestions(alice.request, collection.id)).toEqual([]);
});

test("empty options are refused with the shared schema's message", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo);
	const collection = await alice.createCollection(title);
	await openCollection(page, collection.id, title);
	await openNewEditor(page, collection.id);

	await promptField(page).fill("Is this a question?");
	await optionField(page, 1).fill("Yes");
	await page.getByRole("button", { name: "Add question" }).click();

	await expect(optionField(page, 2)).toHaveAccessibleDescription(/You must enter the option's text\./);
	await expect(optionField(page, 2)).toBeFocused();
	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/new`);
	expect(await storedQuestions(alice.request, collection.id)).toEqual([]);
});

test(`options cannot go below ${MCQ_MIN_OPTIONS} or above ${MCQ_MAX_OPTIONS}`, async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo);
	const collection = await alice.createCollection(title);
	await openCollection(page, collection.id, title);
	await openNewEditor(page, collection.id);

	const range = `A multiple-choice question has ${MCQ_MIN_OPTIONS} to ${MCQ_MAX_OPTIONS} options.`;

	// At the minimum, every Remove button is disabled and the limit is explained.
	await expect(optionFields(page)).toHaveCount(MCQ_MIN_OPTIONS);
	for (let n = 1; n <= MCQ_MIN_OPTIONS; n++) {
		await expect(removeButton(page, n)).toBeDisabled();
		await expect(removeButton(page, n)).toHaveAccessibleDescription(`${range} This one has the minimum, so none can be removed.`);
	}

	// One more option makes them removable; removing it again goes back to the minimum.
	const addOption = page.getByRole("button", { name: "Add option" });
	await addOption.click();
	await expect(removeButton(page, 1)).toBeEnabled();
	await removeButton(page, MCQ_MIN_OPTIONS + 1).click();
	await expect(optionFields(page)).toHaveCount(MCQ_MIN_OPTIONS);
	await expect(removeButton(page, 1)).toBeDisabled();

	// Up to the maximum, then Add option is disabled.
	for (let n = MCQ_MIN_OPTIONS; n < MCQ_MAX_OPTIONS; n++) {
		await addOption.click();
	}
	await expect(optionFields(page)).toHaveCount(MCQ_MAX_OPTIONS);
	await expect(addOption).toBeDisabled();
	await expect(addOption).toHaveAccessibleDescription(`${range} This one has the maximum, so no more can be added.`);
	await expectAccessible(page);
});

test("a question with no correct option is saved as a poll", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo);
	const collection = await alice.createCollection(title);
	await openCollection(page, collection.id, title);
	await openNewEditor(page, collection.id);

	await promptField(page).fill("Tea or coffee?");
	await optionField(page, 1).fill("Tea");
	await optionField(page, 2).fill("Coffee");
	await page.getByRole("button", { name: "Add question" }).click();

	await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
	await expect(page.getByRole("status")).toHaveText("Question 1 added.");
	const card = questionCard(page, 1);
	await expect(card.getByText("No option is marked correct, so this works as a poll.")).toBeVisible();
	// No option carries the "Correct" tag.
	await expect(card.getByText(/^Correct:?$/)).toHaveCount(0);

	const stored = await storedQuestions(alice.request, collection.id);
	expect(stored.map((q) => q.content.options.map((o) => o.correct))).toEqual([[false, false]]);
});

test("the editor's fields are named once by their labels", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo);
	const collection = await alice.createCollection(title);
	await openCollection(page, collection.id, title);
	await openNewEditor(page, collection.id);

	// What a screen reader announces for each field: its label, once.
	await expect(promptField(page)).toHaveAccessibleName("Question");
	await expect(optionField(page, 1)).toHaveAccessibleName("Option 1");
	await expect(optionField(page, 2)).toHaveAccessibleName("Option 2");
	await expect(page.getByRole("textbox", { name: "Question", exact: true })).toHaveCount(1);
});
