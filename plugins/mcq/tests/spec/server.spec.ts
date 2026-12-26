import { AnswerError, QuestionContentError } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { serverPlugin } from "../support/plugin.js";

/*
 * F14, slice first-party (F3): the mcq plugin's server part does what the
 * API's mcq module does today. The expectations are restated here, with the
 * messages the API gives, because a package never imports an app.
 */

const FIRST = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const SECOND = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";
const UNKNOWN = "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const MCQ_UNKNOWN_OPTION = "One of the options no longer exists. Reload the question and try again.";
const MCQ_ANSWER_UNKNOWN_OPTION = "One of the options you chose is not in this question. Reload the page and try again.";
const MCQ_ANSWER_ONE_OPTION = "You can choose only one option.";
const MCQ_ANSWER_NO_OPTION = "You must choose an option.";

const stored = {
	allowMultiple: true,
	options: [
		{ id: FIRST, text: "A", correct: true },
		{ id: SECOND, text: "B", correct: false },
	],
};

/** Content as the plugin's own input schema parses what an instructor sent. */
function input(sent: unknown) {
	return serverPlugin().shared.schemas.contentInput.parse(sent);
}

function storedFrom(sent: unknown, previous?: unknown) {
	return serverPlugin().server.toStoredContent(input(sent), previous) as { allowMultiple: boolean; options: Array<{ id: string; text: string; correct: boolean }> };
}

describe("the mcq plugin's toStoredContent (F3)", () => {
	it("gives each option on a new question an id of its own, keeping order, text and correctness", () => {
		const content = storedFrom({ options: [{ text: "A", correct: true }, { text: "B", correct: false }] });

		expect(content.options.map(({ text, correct }) => ({ text, correct }))).toEqual([
			{ text: "A", correct: true },
			{ text: "B", correct: false },
		]);
		expect(content.options[0].id).toMatch(UUID);
		expect(content.options[1].id).toMatch(UUID);
		expect(content.options[0].id).not.toBe(content.options[1].id);
	});

	it("makes a question single choice when allowMultiple is left out, and keeps it when sent", () => {
		const sent = { options: [{ text: "A", correct: true }, { text: "B", correct: false }] };

		expect(storedFrom(sent).allowMultiple).toBe(false);
		expect(storedFrom({ ...sent, allowMultiple: true }).allowMultiple).toBe(true);
	});

	it("ignores an id sent when creating, as every id is the server's on create", () => {
		const content = storedFrom({ options: [{ id: FIRST, text: "A", correct: true }, { text: "B", correct: false }] });

		expect(content.options[0].id).toMatch(UUID);
		expect(content.options[0].id).not.toBe(FIRST);
	});

	it("keeps the id of an option sent back on replace, whatever its text or place", () => {
		const content = storedFrom(
			{
				allowMultiple: true,
				options: [
					{ id: SECOND, text: "B, reworded", correct: true },
					{ id: FIRST, text: "A", correct: false },
					{ text: "C", correct: false },
				],
			},
			stored,
		);

		expect(content.options.map(({ id, text }) => ({ id, text })).slice(0, 2)).toEqual([
			{ id: SECOND, text: "B, reworded" },
			{ id: FIRST, text: "A" },
		]);
		expect(content.options[2].id).toMatch(UUID);
		expect([FIRST, SECOND]).not.toContain(content.options[2].id);
	});

	it("refuses an id on replace that the stored question does not have", () => {
		const replace = () =>
			storedFrom({ options: [{ id: UNKNOWN, text: "A", correct: true }, { text: "B", correct: false }] }, stored);

		expect(replace).toThrow(QuestionContentError);
		expect(replace).toThrow(MCQ_UNKNOWN_OPTION);
	});

	it("does not give a removed option's id to a new option", () => {
		const content = storedFrom({ options: [{ id: FIRST, text: "A", correct: true }, { text: "New", correct: false }] }, stored);

		expect(content.options[0].id).toBe(FIRST);
		expect(content.options[1].id).not.toBe(SECOND);
	});

	it("keeps an id only once if the input repeats it, not relying on the input schema", () => {
		const parsed = { options: [{ id: FIRST, text: "A", correct: true }, { id: FIRST, text: "B", correct: false }] };

		const content = serverPlugin().server.toStoredContent(parsed, stored) as typeof stored;

		expect(content.options[0].id).toBe(FIRST);
		expect(content.options[1].id).toMatch(UUID);
		expect(content.options[1].id).not.toBe(FIRST);
	});
});

describe("the mcq plugin's toStudentContent (F3)", () => {
	it("gives each option's id and text and allowMultiple, never whether an option is correct", () => {
		const content = serverPlugin().server.toStudentContent(stored);

		expect(content).toEqual({
			allowMultiple: true,
			options: [
				{ id: FIRST, text: "A" },
				{ id: SECOND, text: "B" },
			],
		});
		expect(JSON.stringify(content)).not.toContain("correct");
	});

	it("parses with the plugin's student content schema", () => {
		const content = serverPlugin().server.toStudentContent(stored);

		expect(serverPlugin().shared.schemas.studentContent.safeParse(content).success).toBe(true);
	});
});

describe("the mcq plugin's validateAnswer (F3)", () => {
	const validate = (content: typeof stored, optionIds: string[]) => () => serverPlugin().server.validateAnswer(content, { optionIds });

	it("takes one or several options of a select-all question", () => {
		expect(validate(stored, [FIRST])).not.toThrow();
		expect(validate(stored, [FIRST, SECOND])).not.toThrow();
	});

	it("refuses several options of a single-choice question", () => {
		const single = { ...stored, allowMultiple: false };

		expect(validate(single, [FIRST, SECOND])).toThrow(AnswerError);
		expect(validate(single, [FIRST, SECOND])).toThrow(MCQ_ANSWER_ONE_OPTION);
		expect(validate(single, [FIRST])).not.toThrow();
	});

	it("refuses no option", () => {
		expect(validate(stored, [])).toThrow(AnswerError);
		expect(validate(stored, [])).toThrow(MCQ_ANSWER_NO_OPTION);
	});

	it("refuses an option the question does not have", () => {
		expect(validate(stored, [UNKNOWN])).toThrow(AnswerError);
		expect(validate(stored, [FIRST, UNKNOWN])).toThrow(MCQ_ANSWER_UNKNOWN_OPTION);
	});

	it("compares ids ignoring case", () => {
		expect(validate(stored, [FIRST.toUpperCase()])).not.toThrow();
	});
});

describe("the mcq plugin has no checker part (F4)", () => {
	it("has no checked part, so it is not a checked type", () => {
		expect("checked" in serverPlugin() && serverPlugin().checked !== undefined).toBe(false);
	});
});
