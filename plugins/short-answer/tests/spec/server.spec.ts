import { AnswerError } from "@engageed/plugin-sdk";
import { DEFAULT_MAX_GROUPS } from "@engageed/plugin-sdk/maths";
import { describe, expect, it } from "vitest";
import { SHORT_ANSWER_MAX_LENGTH } from "../../src/schemas.js";
import { serverPlugin } from "../support/plugin.js";

/*
 * F16 (AC1, AC2, AC3): the server part. It stores what the instructor typed,
 * gives a student only the length limit, and takes any answer the schema
 * parsed.
 */

interface Stored {
	acceptedAnswers: string[];
	caseSensitive: boolean;
	ignoreAccents: boolean;
	maxGroups: number;
}

/** What the plugin stores for what an instructor sent, as the API's save path does: parse the input, then store it. */
async function storedFrom(sent: unknown, previous?: unknown): Promise<Stored> {
	const plugin = await serverPlugin();
	return plugin.server.toStoredContent(plugin.shared.schemas.contentInput.parse(sent), previous) as Stored;
}

const previous: Stored = { acceptedAnswers: ["Paris"], caseSensitive: true, ignoreAccents: true, maxGroups: 4 };

describe("the short answer plugin's toStoredContent", () => {
	it("keeps the accepted answers in the instructor's order and spelling", async () => {
		const content = await storedFrom({ acceptedAnswers: ["Lutetia", "paris", "Le Chatelier"] });

		expect(content.acceptedAnswers).toEqual(["Lutetia", "paris", "Le Chatelier"]);
	});

	it("keeps an accepted answer trimmed, but otherwise as typed", async () => {
		const content = await storedFrom({ acceptedAnswers: ["  Paris. ", "carbon  dioxide"] });

		expect(content.acceptedAnswers).toEqual(["Paris.", "carbon  dioxide"]);
	});

	it("fills the defaults when the options are left out: case and accents off, 10 groups", async () => {
		const content = await storedFrom({ acceptedAnswers: ["Paris"] });

		expect(content).toEqual({ acceptedAnswers: ["Paris"], caseSensitive: false, ignoreAccents: false, maxGroups: DEFAULT_MAX_GROUPS });
		expect(DEFAULT_MAX_GROUPS).toBe(10);
	});

	it("keeps the options that are sent", async () => {
		const content = await storedFrom({ acceptedAnswers: [], caseSensitive: true, ignoreAccents: true, maxGroups: 25 });

		expect(content).toEqual({ acceptedAnswers: [], caseSensitive: true, ignoreAccents: true, maxGroups: 25 });
	});

	it("goes back to the defaults when a replace leaves an option out, not to the stored value", async () => {
		const content = await storedFrom({ acceptedAnswers: ["Paris"] }, previous);

		expect(content).toEqual({ acceptedAnswers: ["Paris"], caseSensitive: false, ignoreAccents: false, maxGroups: DEFAULT_MAX_GROUPS });
	});

	it("stores the options a replace sends over the stored ones", async () => {
		const content = await storedFrom({ acceptedAnswers: ["Paris"], caseSensitive: false, maxGroups: 7 }, previous);

		expect(content).toEqual({ acceptedAnswers: ["Paris"], caseSensitive: false, ignoreAccents: false, maxGroups: 7 });
	});

	it("stores content the plugin's own content schema parses", async () => {
		const plugin = await serverPlugin();

		const content = await storedFrom({ acceptedAnswers: ["Paris", "Lutetia"], ignoreAccents: true });

		expect(plugin.shared.schemas.content.safeParse(content).success).toBe(true);
	});
});

describe("the short answer plugin's toStudentContent", () => {
	const content: Stored = { acceptedAnswers: ["Paris", "Lutetia"], caseSensitive: true, ignoreAccents: true, maxGroups: 10 };

	it("gives only the longest answer a student may type", async () => {
		const plugin = await serverPlugin();

		expect(plugin.server.toStudentContent(content)).toEqual({ maxLength: SHORT_ANSWER_MAX_LENGTH });
		expect(SHORT_ANSWER_MAX_LENGTH).toBe(60);
	});

	it("never gives an accepted answer or an option away", async () => {
		const plugin = await serverPlugin();

		const text = JSON.stringify(plugin.server.toStudentContent(content));

		for (const hidden of ["Paris", "Lutetia", "acceptedAnswers", "caseSensitive", "ignoreAccents", "maxGroups"]) {
			expect(text).not.toContain(hidden);
		}
	});

	it("parses with the plugin's student content schema, for a poll too", async () => {
		const plugin = await serverPlugin();

		expect(plugin.shared.schemas.studentContent.safeParse(plugin.server.toStudentContent(content)).success).toBe(true);
		expect(plugin.shared.schemas.studentContent.safeParse(plugin.server.toStudentContent({ ...content, acceptedAnswers: [] })).success).toBe(true);
	});
});

describe("the short answer plugin's validateAnswer", () => {
	const content: Stored = { acceptedAnswers: ["Paris"], caseSensitive: false, ignoreAccents: false, maxGroups: 10 };

	it("takes an answer its schema parsed, right or wrong, and for a poll", async () => {
		const plugin = await serverPlugin();

		expect(() => plugin.server.validateAnswer(content, { text: "Paris" })).not.toThrow();
		expect(() => plugin.server.validateAnswer(content, { text: "Lyon" })).not.toThrow();
		expect(() => plugin.server.validateAnswer({ ...content, acceptedAnswers: [] }, { text: "anything" })).not.toThrow();
	});

	it("takes an answer of the longest length", async () => {
		const plugin = await serverPlugin();
		const answer = plugin.shared.schemas.answer.parse({ text: "x".repeat(SHORT_ANSWER_MAX_LENGTH) });

		expect(() => plugin.server.validateAnswer(content, answer)).not.toThrow();
	});

	it("refuses an answer that is empty once the question ignores accents, which matches nothing", async () => {
		const plugin = await serverPlugin();
		const answer = plugin.shared.schemas.answer.parse({ text: "\u0301\u0302" });
		const message = "Your answer needs a letter, a number or a symbol besides . ! and ?.";

		expect(() => plugin.server.validateAnswer({ ...content, ignoreAccents: true }, answer)).toThrow(AnswerError);
		expect(() => plugin.server.validateAnswer({ ...content, ignoreAccents: true }, answer)).toThrow(message);
		expect(() => plugin.server.validateAnswer(content, answer)).not.toThrow();
	});
});
