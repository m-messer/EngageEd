import { expect, type Page } from "@playwright/test";
import type { Instructor } from "../env.js";

/**
 * Signs in through the real single sign-on round trip: EngageEd's sign-in
 * link, the identity provider's form, then back to EngageEd. Starts from
 * wherever `page` is; the caller checks where it lands.
 */
export async function signInThroughIdp(page: Page, instructor: Instructor): Promise<void> {
	await page.getByRole("link", { name: "Sign in with your institution account" }).click();
	// Keycloak's login form. Another provider needs these names changed.
	await page.getByLabel("Username or email").fill(instructor.username);
	await page.getByLabel("Password", { exact: true }).fill(instructor.password);
	await page.getByRole("button", { name: "Sign In" }).click();
	await expect(page.getByRole("button", { name: "Log out" })).toBeVisible();
}
