import type {
	CurrentQuestionEnvelopeResponse,
	QuestionEnvelopeResponse,
	QuestionListEnvelopeResponse,
	QuestionResultsEnvelopeResponse,
	SubmitResponseEnvelopeResponse,
} from "@engageed/shared";
import { describe, expectTypeOf, test } from "vitest";
import type { currentQuestion, submitResponse } from "../../../src/api/participants";
import type { createQuestion, getQuestion, listQuestions, reorderQuestions, updateQuestion } from "../../../src/api/questions";
import type { getQuestionResults } from "../../../src/api/sessions";

// The clients resolve with the bodies of @engageed/shared's envelope response
// types, not types of their own (the zod schemas are the contract, and the
// API sends exactly these), so a change on either side fails the
// type-check here. At run time each body is parsed in two steps: its
// envelope with the shared schema, then each type's own part with the
// installed plugin's schema (see `api/envelopes.ts`).

describe("the API clients resolve with the shared response bodies", () => {
	test("GET /api/participants/me/question", () => {
		expectTypeOf<Awaited<ReturnType<typeof currentQuestion>>>().toEqualTypeOf<CurrentQuestionEnvelopeResponse>();
	});

	test("PUT /api/participants/me/response", () => {
		expectTypeOf<Awaited<ReturnType<typeof submitResponse>>>().toEqualTypeOf<SubmitResponseEnvelopeResponse>();
	});

	test("one question: GET, POST and PUT", () => {
		expectTypeOf<Awaited<ReturnType<typeof getQuestion>>>().toEqualTypeOf<QuestionEnvelopeResponse["question"]>();
		expectTypeOf<Awaited<ReturnType<typeof createQuestion>>>().toEqualTypeOf<QuestionEnvelopeResponse["question"]>();
		expectTypeOf<Awaited<ReturnType<typeof updateQuestion>>>().toEqualTypeOf<QuestionEnvelopeResponse["question"]>();
	});

	test("the list of questions: GET and the reorder", () => {
		expectTypeOf<Awaited<ReturnType<typeof listQuestions>>>().toEqualTypeOf<QuestionListEnvelopeResponse["questions"]>();
		expectTypeOf<Awaited<ReturnType<typeof reorderQuestions>>>().toEqualTypeOf<QuestionListEnvelopeResponse["questions"]>();
	});

	test("GET …/results", () => {
		expectTypeOf<Awaited<ReturnType<typeof getQuestionResults>>>().toEqualTypeOf<QuestionResultsEnvelopeResponse>();
	});
});
