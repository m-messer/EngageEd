import type {
	CurrentQuestionResponse,
	QuestionListResponse,
	QuestionResponse,
	QuestionResultsResponse,
	SubmitResponseResponse,
} from "@engageed/shared";
import { describe, expectTypeOf, test } from "vitest";
import type { currentQuestion, submitResponse } from "../../../src/api/participants";
import type { createQuestion, getQuestion, listQuestions, reorderQuestions, updateQuestion } from "../../../src/api/questions";
import type { getQuestionResults } from "../../../src/api/sessions";

// The clients resolve with the bodies of @engageed/shared's response types
// over the envelopes, not types of their own (the zod schemas are the contract, and the
// API sends exactly these), so a change on either side fails the
// type-check here. At run time each body is parsed in two steps: its
// envelope with the shared schema, then each type's own part with the
// installed plugin's schema (see `api/envelopes.ts`).

describe("the API clients resolve with the shared response bodies", () => {
	test("GET /api/participants/me/question", () => {
		expectTypeOf<Awaited<ReturnType<typeof currentQuestion>>>().toEqualTypeOf<CurrentQuestionResponse>();
	});

	test("PUT /api/participants/me/response", () => {
		expectTypeOf<Awaited<ReturnType<typeof submitResponse>>>().toEqualTypeOf<SubmitResponseResponse>();
	});

	test("one question: GET, POST and PUT", () => {
		expectTypeOf<Awaited<ReturnType<typeof getQuestion>>>().toEqualTypeOf<QuestionResponse["question"]>();
		expectTypeOf<Awaited<ReturnType<typeof createQuestion>>>().toEqualTypeOf<QuestionResponse["question"]>();
		expectTypeOf<Awaited<ReturnType<typeof updateQuestion>>>().toEqualTypeOf<QuestionResponse["question"]>();
	});

	test("the list of questions: GET and the reorder", () => {
		expectTypeOf<Awaited<ReturnType<typeof listQuestions>>>().toEqualTypeOf<QuestionListResponse["questions"]>();
		expectTypeOf<Awaited<ReturnType<typeof reorderQuestions>>>().toEqualTypeOf<QuestionListResponse["questions"]>();
	});

	test("GET …/results", () => {
		expectTypeOf<Awaited<ReturnType<typeof getQuestionResults>>>().toEqualTypeOf<QuestionResultsResponse>();
	});
});
