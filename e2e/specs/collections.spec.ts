import { collectionResponseSchema } from "@engageed/shared";
import type { Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";

const HOME = "/EducatorHome";

/** The polite status region under the Collections heading. */
const status = (page: Page) => page.getByRole("status");

const listHeading = (page: Page) => page.getByRole("heading", { level: 2, name: "Collections" });

/** Opens the home page and waits for the list (or its empty state) to load. */
async function openHome(page: Page) {
	await page.goto(HOME);
	await expect(page.getByRole("heading", { level: 1, name: "Educator Home" })).toBeVisible();
	await expect(page.getByText("Loading your collections…")).toHaveCount(0);
}

test("create a collection through the New collection dialog", async ({ alice }, testInfo) => {
	const { page } = alice;
	// Seed one so the list is populated and offers "New collection" whatever else is in the database.
	await alice.createCollection(uniqueTitle(testInfo, "Existing"));
	await openHome(page);

	await page.getByRole("button", { name: "New collection" }).click();

	const dialog = page.getByRole("dialog", { name: "New collection" });
	await expect(dialog).toBeVisible();
	const field = dialog.getByRole("textbox", { name: "Title", exact: true });
	await expect(field).toBeFocused();
	await expect(field).toHaveValue("");
	await expectAccessible(page);

	const title = uniqueTitle(testInfo, "Created");
	await field.fill(title);
	const created = page.waitForResponse(
		(response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/collections",
	);
	await dialog.getByRole("button", { name: "Create" }).click();
	// Clean up whatever the page created, even if the rest of the test fails.
	const response = await created;
	expect(response.status()).toBe(201);
	const id = collectionResponseSchema.parse(await response.json()).collection.id;
	alice.deleteAfterTest(id);

	await expect(dialog).toBeHidden();
	const link = page.getByRole("link", { name: title, exact: true });
	await expect(link).toBeVisible();
	await expect(link).toHaveAttribute("href", `/collections/${id}`);

	await expect(status(page)).toHaveText(`Created “${title}”.`);
	await expect(link).toBeFocused();
	await expectAccessible(page);

	// It was stored, not just added to the page.
	const stored = await alice.request.get(`/api/collections/${id}`);
	expect(stored.status()).toBe(200);
	expect(collectionResponseSchema.parse(await stored.json()).collection.title).toBe(title);
	await openHome(page);
	await expect(page.getByRole("link", { name: title, exact: true })).toBeVisible();
});

test("the New collection dialog refuses an empty title and Cancel creates nothing", async ({ alice }, testInfo) => {
	const { page } = alice;
	await alice.createCollection(uniqueTitle(testInfo, "Existing"));
	await openHome(page);
	const before = await page.getByRole("list").getByRole("listitem").count();
	// Nothing may reach the server either, not just the page's list.
	const writes: string[] = [];
	page.on("request", (request) => {
		if (request.method() !== "GET") {
			writes.push(`${request.method()} ${request.url()}`);
		}
	});

	const opener = page.getByRole("button", { name: "New collection" });
	await opener.click();
	const dialog = page.getByRole("dialog", { name: "New collection" });
	const field = dialog.getByRole("textbox", { name: "Title", exact: true });
	await field.fill("   ");
	await dialog.getByRole("button", { name: "Create" }).click();

	await expect(dialog).toBeVisible();
	await expect(dialog.getByText("You must enter a title.")).toBeVisible();
	await expectAccessible(page);

	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	await expect(opener).toBeFocused();
	await expect(page.getByRole("list").getByRole("listitem")).toHaveCount(before);
	expect(writes).toEqual([]);
});

test("rename a collection through its Rename dialog", async ({ alice }, testInfo) => {
	const { page } = alice;
	const oldTitle = uniqueTitle(testInfo, "Before");
	const collection = await alice.createCollection(oldTitle);
	await openHome(page);

	await page.getByRole("button", { name: `Rename ${oldTitle}`, exact: true }).click();

	const dialog = page.getByRole("dialog", { name: `Rename “${oldTitle}”` });
	await expect(dialog).toBeVisible();
	const field = dialog.getByRole("textbox", { name: "Title", exact: true });
	await expect(field).toHaveValue(oldTitle);
	await expect(field).toBeFocused();
	await expectAccessible(page);

	const newTitle = uniqueTitle(testInfo, "After");
	await field.fill(newTitle);
	await dialog.getByRole("button", { name: "Save" }).click();

	await expect(dialog).toBeHidden();
	await expect(status(page)).toHaveText(`Renamed “${oldTitle}” to “${newTitle}”.`);
	await expect(page.getByRole("link", { name: newTitle, exact: true })).toBeVisible();
	await expect(page.getByRole("link", { name: oldTitle, exact: true })).toHaveCount(0);
	// Focus goes back to the button that opened the dialog, which now names the new title.
	await expect(page.getByRole("button", { name: `Rename ${newTitle}`, exact: true })).toBeFocused();
	await expectAccessible(page);

	const stored = await alice.request.get(`/api/collections/${collection.id}`);
	expect(collectionResponseSchema.parse(await stored.json()).collection.title).toBe(newTitle);
	await openHome(page);
	await expect(page.getByRole("link", { name: newTitle, exact: true })).toBeVisible();
	await expect(page.getByRole("link", { name: oldTitle, exact: true })).toHaveCount(0);
});

test("delete a collection through its confirmation dialog", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo, "Doomed");
	const collection = await alice.createCollection(title);
	await openHome(page);

	const deleteButton = page.getByRole("button", { name: `Delete ${title}`, exact: true });

	// Cancel first: nothing is deleted and focus goes back to the row's button.
	await deleteButton.click();
	let dialog = page.getByRole("dialog", { name: `Delete “${title}”?` });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByText("This collection, all of its questions and its past sessions with their responses will be deleted. This cannot be undone.")).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await expectAccessible(page);
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	await expect(deleteButton).toBeFocused();
	await expect(page.getByRole("link", { name: title, exact: true })).toBeVisible();

	await deleteButton.click();
	dialog = page.getByRole("dialog", { name: `Delete “${title}”?` });
	await dialog.getByRole("button", { name: "Delete", exact: true }).click();

	await expect(dialog).toBeHidden();
	await expect(status(page)).toHaveText(`Deleted “${title}”.`);
	await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(0);
	// The row and its button are gone, so focus goes to the list heading.
	await expect(listHeading(page)).toBeFocused();
	await expectAccessible(page);

	expect((await alice.request.get(`/api/collections/${collection.id}`)).status()).toBe(404);
	await openHome(page);
	await expect(page.getByRole("link", { name: title, exact: true })).toHaveCount(0);
});

test("the title field in the collection dialogs is named Title", async ({ alice }, testInfo) => {
	const { page } = alice;
	const title = uniqueTitle(testInfo);
	await alice.createCollection(title);
	await openHome(page);

	await page.getByRole("button", { name: "New collection" }).click();
	const create = page.getByRole("dialog", { name: "New collection" });
	await expect(create.getByLabel("Title", { exact: true })).toHaveAccessibleName("Title");
	await create.getByRole("button", { name: "Cancel" }).click();
	await expect(create).toBeHidden();

	await page.getByRole("button", { name: `Rename ${title}`, exact: true }).click();
	const rename = page.getByRole("dialog", { name: `Rename “${title}”` });
	await expect(rename.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(title);
});
