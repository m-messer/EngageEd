import { expect, test as setup } from "@playwright/test";
import { ALICE, BOB } from "./env.js";
import { signInThroughIdp } from "./support/signIn.js";

// Each instructor signs in once per run; the specs reuse the saved session cookie.
for (const instructor of [ALICE, BOB]) {
	setup(`sign in as ${instructor.displayName}`, async ({ page }) => {
		await page.goto("/");
		await signInThroughIdp(page, instructor);
		await expect(page.getByRole("heading", { level: 1, name: "Educator Home" })).toBeVisible();
		await expect(page.getByText(instructor.displayName)).toBeVisible();
		await page.context().storageState({ path: instructor.storageState });
	});
}
