import { describe, expectTypeOf, it } from "vitest";
import type {
	CurrentQuestionEnvelopeResponse,
	PreviewAnswerResponse,
	QuestionEnvelopeResponse,
	QuestionListEnvelopeResponse,
	QuestionResultsEnvelopeResponse,
	SubmitResponseEnvelopeResponse,
} from "@engageed/shared";
import type { AnswerPreviewService } from "../../../src/services/answer-preview";
import type { QuestionStore } from "../../../src/services/questions";
import type { ResponseStore, StoredAnswer } from "../../../src/services/responses";

/*
 * The services return the bodies of @engageed/shared's response types, not
 * types of their own (the zod schemas are the contract), so a change on
 * either side fails the type-check here. The routes send them with
 * `satisfies` the same types.
 */

describe("the services' results are the shared response bodies", () => {
	it("gives GET /api/participants/me/question its body", () => {
		expectTypeOf<Awaited<ReturnType<ResponseStore["current"]>>>().toEqualTypeOf<
			CurrentQuestionEnvelopeResponse | undefined
		>();
	});

	it("gives PUT /api/participants/me/response the answer it stores", () => {
		expectTypeOf<StoredAnswer["answer"]>().toEqualTypeOf<SubmitResponseEnvelopeResponse["answer"]>();
	});

	it("gives POST /api/participants/me/preview its body", () => {
		expectTypeOf<Awaited<ReturnType<AnswerPreviewService["preview"]>>>().toEqualTypeOf<PreviewAnswerResponse>();
	});

	it("gives the question routes their questions", () => {
		expectTypeOf<Awaited<ReturnType<QuestionStore["list"]>>>().toEqualTypeOf<QuestionListEnvelopeResponse["questions"]>();
		expectTypeOf<Awaited<ReturnType<QuestionStore["reorder"]>>>().toEqualTypeOf<
			QuestionListEnvelopeResponse["questions"]
		>();
		expectTypeOf<Awaited<ReturnType<QuestionStore["create"]>>>().toEqualTypeOf<QuestionEnvelopeResponse["question"]>();
		expectTypeOf<Awaited<ReturnType<QuestionStore["get"]>>>().toEqualTypeOf<
			QuestionEnvelopeResponse["question"] | undefined
		>();
		expectTypeOf<Awaited<ReturnType<QuestionStore["update"]>>>().toEqualTypeOf<
			QuestionEnvelopeResponse["question"] | undefined
		>();
	});

	it("gives the results route the question as the session showed it", () => {
		expectTypeOf<Awaited<ReturnType<ResponseStore["question"]>>>().toEqualTypeOf<
			QuestionResultsEnvelopeResponse["question"] | undefined
		>();
	});
});
