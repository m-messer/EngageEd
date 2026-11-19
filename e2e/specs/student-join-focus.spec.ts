import { joinPath } from "@engageed/shared";
import { expect, expectAccessible, mcq, test, uniqueTitle } from "../fixtures.js";

// F7 "student join": where focus goes once a student has joined. Joining from
// /join opens the session's link, which loads who the student is before it
// shows them waiting; keyboard and screen-reader users must land on the
// "You're in as" heading, not on the page's body.

const PHONE = { width: 360, height: 740 };

test("joining from /join puts focus on the \"You're in as\" heading", async ({ alice, browser }, testInfo) => {
	const collection = await alice.createCollection(uniqueTitle(testInfo, "Join focus"));
	await alice.createQuestion(collection.id, mcq("Which planet is largest?", ["Jupiter", "Mars"]));
	const session = await alice.startSession(collection.id);

	const context = await browser.newContext({ viewport: PHONE });
	try {
		const student = await context.newPage();
		await student.goto("/join");
		await student.getByRole("textbox", { name: /join code/i }).fill(session.joinCode);
		await student.getByRole("textbox", { name: /name/i }).fill("Kai Keyboard");
		await student.getByRole("textbox", { name: /name/i }).press("Enter");

		await expect(student).toHaveURL((url) => url.pathname === joinPath(session.joinCode));
		const heading = student.getByRole("heading", { level: 1, name: /You[’']re in as Kai Keyboard/ });
		await expect(heading).toBeVisible();
		await expect(heading).toBeFocused();
		await expectAccessible(student);
	} finally {
		await context.close();
	}
});
