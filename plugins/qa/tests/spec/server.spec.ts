import { describe, expect, it } from "vitest";
import { serverPlugin } from "../support/plugin.js";

/*
 * F18 "Q&A", api-slot slice: the server part. A Q&A slot's prompt and
 * explanation are core's, so the plugin stores an empty object and gives a
 * student an empty object.
 */

/** What the plugin stores for what an instructor sent, as the API's save path does: parse the input, then store it. */
async function storedFrom(sent: unknown, previous?: unknown): Promise<unknown> {
	const plugin = await serverPlugin();
	return plugin.server.toStoredContent(plugin.shared.schemas.contentInput.parse(sent), previous);
}

describe("the Q&A plugin's toStoredContent", () => {
	it("stores an empty object for a new slot", async () => {
		expect(await storedFrom({})).toEqual({});
	});

	it("stores an empty object for an edit of a stored slot", async () => {
		expect(await storedFrom({}, {})).toEqual({});
	});

	it("stores content the plugin's own content schema parses", async () => {
		const plugin = await serverPlugin();

		expect(plugin.shared.schemas.content.safeParse(await storedFrom({})).success).toBe(true);
	});
});

describe("the Q&A plugin's toStudentContent", () => {
	it("gives a student an empty object, which its student content schema parses", async () => {
		const plugin = await serverPlugin();

		const studentContent = plugin.server.toStudentContent({});

		expect(studentContent).toEqual({});
		expect(plugin.shared.schemas.studentContent.safeParse(studentContent).success).toBe(true);
	});
});
