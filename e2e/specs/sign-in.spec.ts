import { SIGN_IN_ERROR_MESSAGES, signInErrorSchema } from "@engageed/shared";
import { ALICE } from "../env.js";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";
import { signInThroughIdp } from "../support/signIn.js";

const SIGN_IN_LINK = "Sign in with your institution account";

// Every test here starts signed out, in a context of its own with no saved session.

test("signed out, the home page offers single sign-on", async ({ browser }) => {
	const context = await browser.newContext();
	const page = await context.newPage();

	await page.goto("/");

	await expect(page.getByRole("heading", { level: 1, name: "Engage Ed" })).toBeVisible();
	await expect(page.getByRole("heading", { level: 2, name: "Educator sign-in" })).toBeVisible();
	await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
	await expect(page.getByRole("button", { name: "Log out" })).toHaveCount(0);
	await expect(page).toHaveTitle("Sign in – EngageEd");
	await expectAccessible(page);

	await context.close();
});

test("a signed-out deep link goes to sign-in and comes back to the same page afterwards", async ({
	alice,
	browser,
}, testInfo) => {
	const title = uniqueTitle(testInfo);
	const collection = await alice.createCollection(title);
	const path = `/collections/${collection.id}`;

	const context = await browser.newContext();
	const page = await context.newPage();

	await page.goto(path);

	await expect(page).toHaveURL((url) => url.pathname === "/" && url.searchParams.get("returnTo") === path);
	await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();

	await signInThroughIdp(page, ALICE);

	await expect(page).toHaveURL((url) => url.pathname === path);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(page.getByText(ALICE.displayName)).toBeVisible();

	// A session of its own: log it out so it does not linger in Valkey.
	await page.getByRole("button", { name: "Log out" }).click();
	await context.close();
});

for (const code of signInErrorSchema.options) {
	test(`?signInError=${code} shows its message, focuses it and drops the query`, async ({ browser }) => {
		const context = await browser.newContext();
		const page = await context.newPage();

		await page.goto(`/?signInError=${code}&returnTo=${encodeURIComponent("/EducatorHome")}`);

		const alert = page.getByRole("alert");
		await expect(alert).toHaveText(SIGN_IN_ERROR_MESSAGES[code]);
		await expect(alert).toBeFocused();
		// The code goes from the address bar (a reload does not repeat it); returnTo stays.
		await expect(page).toHaveURL(
			(url) =>
				url.pathname === "/" &&
				!url.searchParams.has("signInError") &&
				url.searchParams.get("returnTo") === "/EducatorHome",
		);
		await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
		await expectAccessible(page);

		await page.reload();
		await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
		await expect(page.getByRole("alert")).toHaveCount(0);

		await context.close();
	});
}

test("an unknown ?signInError code shows nothing and is dropped", async ({ browser }) => {
	const context = await browser.newContext();
	const page = await context.newPage();

	await page.goto(`/?signInError=${encodeURIComponent("<b>Your account is locked</b>")}`);

	await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
	await expect(page).toHaveURL((url) => url.pathname === "/" && !url.searchParams.has("signInError"));
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(page.getByText("Your account is locked")).toHaveCount(0);

	await context.close();
});

test("Log out returns to sign-in, and private pages then redirect to sign-in", async ({ browser }) => {
	// Sign in afresh rather than reuse alice's saved session: logging that out
	// would sign every other test out with it.
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto("/");
	await signInThroughIdp(page, ALICE);
	await expect(page).toHaveURL((url) => url.pathname === "/EducatorHome");
	await expect(page.getByRole("heading", { level: 1, name: "Educator Home" })).toBeVisible();

	await page.getByRole("button", { name: "Log out" }).click();

	await expect(page).toHaveURL((url) => url.pathname === "/");
	await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
	await expect(page.getByRole("button", { name: "Log out" })).toHaveCount(0);
	await expect(page.getByText(ALICE.displayName)).toHaveCount(0);

	// The server session is gone, not just the app's memory of it.
	expect((await context.request.get("/api/auth/me")).status()).toBe(401);

	await page.goto("/EducatorHome");
	await expect(page).toHaveURL((url) => url.pathname === "/" && url.searchParams.get("returnTo") === "/EducatorHome");
	await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
	await expect(page.getByRole("heading", { level: 1, name: "Educator Home" })).toHaveCount(0);

	await context.close();
});

test("when the session ends, the next request goes back to sign-in with a notice", async ({
	alice,
	browser,
}, testInfo) => {
	// Seed one so the list offers "New collection".
	await alice.createCollection(uniqueTitle(testInfo, "Existing"));
	// A context of its own from alice's saved session, so dropping its cookie
	// signs no other test out.
	const context = await browser.newContext({ storageState: ALICE.storageState });
	const page = await context.newPage();
	await page.goto("/EducatorHome");
	await expect(page.getByRole("button", { name: "New collection" })).toBeVisible();

	await context.clearCookies();
	await page.getByRole("button", { name: "New collection" }).click();
	const dialog = page.getByRole("dialog", { name: "New collection" });
	await dialog.getByRole("textbox", { name: "Title", exact: true }).fill(uniqueTitle(testInfo, "Never created"));
	await dialog.getByRole("button", { name: "Create" }).click();

	await expect(page).toHaveURL((url) => url.pathname === "/");
	await expect(page.getByText("Your session has ended. Please sign in again.")).toBeVisible();
	await expect(page.getByRole("link", { name: SIGN_IN_LINK })).toBeVisible();
	await expectAccessible(page);

	await context.close();
});
