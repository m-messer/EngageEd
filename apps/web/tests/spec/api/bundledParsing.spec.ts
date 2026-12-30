import axios from "axios";
import { afterEach, describe, expect, test } from "vitest";
import { currentQuestion } from "../../../src/api/participants";
import { listQuestions } from "../../../src/api/questions";
import { getQuestionResults } from "../../../src/api/sessions";
import { bundledRegistry, heldEntry } from "../../bundledEntries";
import { type MockedAxios, mcqQuestion, uuid, week3 } from "../../questionFixtures";

// F18a, slice registry: a bundled type's part loads on demand, so the calls
// that parse what the API sends wait for the types in it to load, and then
// the type's own schema parses its part. The fake type here uses the short
// answer schemas: content `{ answers: [...] }` with at least one answer,
// student content `{}`, results `{ answers: [{ text, count }] }`.

const mockedAxios = axios as unknown as MockedAxios;
const TYPE = "org.example.waited";

let unregister: (() => void) | undefined;

/** Registers a bundled type that loads as soon as it is asked to. */
function registerLoadingType() {
	const held = heldEntry(TYPE);
	unregister = bundledRegistry().registerBundledQuestionType(held.entry);
	return held;
}

afterEach(() => {
	unregister?.();
	unregister = undefined;
});

/** Finishes the type's load as soon as it starts, however many times it is asked. */
async function finishWhenAsked(held: ReturnType<typeof heldEntry>) {
	for (let waited = 0; waited < 50 && held.attempts() === 0; waited++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	expect(held.attempts(), "the call asked for the type's part").toBeGreaterThan(0);
	held.succeed();
}

const stored = (content: unknown) => ({ ...mcqQuestion(1), type: TYPE, content });

describe("the API calls with a bundled type that has not loaded", () => {
	test("listQuestions waits for the type's part, then parses the content with its schema", async () => {
		const held = registerLoadingType();
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [stored({ answers: ["42"] })] } });
		const listing = listQuestions(week3.id);
		await finishWhenAsked(held);
		await expect(listing).resolves.toEqual([stored({ answers: ["42"] })]);
		expect(held.attempts()).toBe(1);

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [stored({ answers: [] })] } });
		await expect(listQuestions(week3.id), "the type's own schema refuses content with no accepted answer").rejects.toBeTruthy();
	});

	test("currentQuestion waits for the part, then refuses student content the type's schema does not list", async () => {
		const held = registerLoadingType();
		const question = { id: uuid(31), type: TYPE, prompt: "Prompt", content: { extra: 1 } };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question, phase: "open", answer: null, feedback: null } });

		const reading = currentQuestion();
		const outcome = expect(reading).rejects.toBeTruthy();
		await finishWhenAsked(held);
		await outcome;
	});

	test("getQuestionResults waits for the part, then parses the results with the type's schema", async () => {
		const held = registerLoadingType();
		const question = stored({ answers: ["42"] });
		const results = { sessionId: uuid(900), questionId: question.id, version: 1, responseCount: 1, type: TYPE, answers: 5 };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { results, question } });

		const reading = getQuestionResults(uuid(900), question.id);
		const outcome = expect(reading).rejects.toBeTruthy();
		await finishWhenAsked(held);
		await outcome;
	});
});
