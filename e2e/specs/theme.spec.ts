import type { Page } from "@playwright/test";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// The theme follows the device's colour scheme (criterion 1), and axe finds no
// WCAG 2.2 AA violation in either scheme on the sign-in page, the instructor
// home, a collection, the question editor and a live session (criterion 4).

const SIGN_IN_LINK = "Sign in with your institution account";

/**
 * The Vuetify theme the app renders, read from the class on the app root
 * (`v-theme--light` or `v-theme--dark`). The class is how Vuetify applies a
 * theme; nothing on the page names it in a way a role or label could find.
 */
async function expectTheme(page: Page, scheme: "light" | "dark") {
	const other = scheme === "light" ? "dark" : "light";
	const root = page.locator(".v-application");
	await expect(root).toHaveClass(new RegExp(`(^|\\s)v-theme--${scheme}(\\s|$)`));
	await expect(root).not.toHaveClass(new RegExp(`(^|\\s)v-theme--${other}(\\s|$)`));
}

/** Emulates the colour scheme and checks the browser now reports it. */
async function emulate(page: Page, scheme: "light" | "dark") {
	await page.emulateMedia({ colorScheme: scheme });
	expect(await page.evaluate<boolean>("window.matchMedia('(prefers-color-scheme: dark)').matches")).toBe(scheme === "dark");
}

for (const scheme of ["light", "dark"] as const) {
	test.describe(`with a ${scheme} colour scheme`, () => {
		test("the signed-out sign-in page uses the matching theme and passes axe", async ({ browser }) => {
			const context = await browser.newContext();
			try {
				const page = await context.newPage();
				await emulate(page, scheme);
				await page.goto("/");
				await expect(page.getByRole("heading", { level: 2, name: "Educator sign-in" })).toBeVisible();
				await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
				await expectTheme(page, scheme);
				await expectAccessible(page);
			} finally {
				await context.close();
			}
		});

		test("the instructor's pages and a live session use the matching theme and pass axe", async ({
			alice,
		}, testInfo) => {
			const { page } = alice;
			await emulate(page, scheme);
			const title = uniqueTitle(testInfo, `Theme ${scheme}`);
			const collection = await alice.createCollection(title);
			const question = await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));

			// The instructor home.
			await page.goto("/EducatorHome");
			await expect(page.getByRole("heading", { level: 1, name: "Educator Home" })).toBeVisible();
			await expect(page.getByText("Loading your collections…")).toHaveCount(0);
			await expect(page.getByRole("link", { name: title, exact: true })).toBeVisible();
			await expectTheme(page, scheme);
			await expectAccessible(page);

			// A collection.
			await page.goto(`/collections/${collection.id}`);
			await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
			await expect(page.getByText("Loading the questions…")).toHaveCount(0);
			await expect(page.getByRole("listitem").filter({ hasText: question.prompt })).toBeVisible();
			await expectTheme(page, scheme);
			await expectAccessible(page);

			// The question editor, for a new question.
			// With more than one question type, Add a question opens a menu of them.
			await page.getByRole("button", { name: "Add a question" }).click();
			await page.getByRole("link", { name: "Multiple choice", exact: true }).click();
			await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}/questions/new`);
			await expect(page.getByRole("heading", { level: 1, name: "New multiple-choice question" })).toBeVisible();
			await expect(page.getByRole("textbox", { name: "Question", exact: true })).toBeVisible();
			await expectTheme(page, scheme);
			await expectAccessible(page);

			// A live session, before and while a question is open. The fixtures end
			// it before deleting the collection.
			const session = await alice.startSession(collection.id);
			await page.goto(`/sessions/${session.id}`);
			await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
			await expect(page.getByText(session.joinCode, { exact: true })).toBeVisible();
			const item = page.getByRole("listitem").filter({ hasText: question.prompt });
			await expect(item).toBeVisible();
			await expectTheme(page, scheme);
			await expectAccessible(page);

			await page.getByRole("button", { name: /^Open\b/ }).click();
			await expect(item).toContainText("Open now");
			await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
			await expectAccessible(page);
		});
	});
}
