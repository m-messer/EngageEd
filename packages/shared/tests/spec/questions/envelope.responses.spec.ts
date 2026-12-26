import { describe, expect, expectTypeOf, it } from "vitest";
import * as shared from "../../../src/index.js";
import {
	type AnswerEnvelope,
	type CurrentQuestionResponse,
	currentQuestionResponseSchema,
	type QuestionEnvelope,
	type QuestionFeedbackEnvelope,
	type QuestionListResponse,
	questionListResponseSchema,
	type QuestionResponse,
	questionResponseSchema,
	type QuestionResultsEnvelope,
	type QuestionResultsResponse,
	questionResultsResponseSchema,
	type StudentQuestionEnvelope,
	type SubmitResponseResponse,
	submitResponseResponseSchema,
} from "../../../src/index.js";

/*
 * The response bodies over the envelopes (ADR-015): what the API sends for
 * a question of any installed type, whose own fields its plugin parses. With
 * the unions gone the plain names are these bodies, and the envelope
 * duplicates that stood beside them while the unions lasted are gone too.
 */

const QUESTION_ID = "6f1c1c3e-2b7a-4d0a-9d3e-0c9a4b0e5f11";
const SESSION_ID = "0b5e7c52-8d0f-4f3a-a1c2-7e9d6b4a3f20";
const NOW = "2026-12-21T10:00:00.000Z";

const storedQuestion = {
	id: QUESTION_ID,
	collectionId: SESSION_ID,
	type: "org.example.short",
	prompt: "What is the capital of France?",
	content: { answers: ["Paris"] },
	explanation: "",
	revealOnClose: false,
	position: 0,
	hasResponses: false,
	inUse: false,
	createdAt: NOW,
	updatedAt: NOW,
};

const DUPLICATE_NAMES = [
	"currentQuestionEnvelopeResponseSchema",
	"submitResponseEnvelopeResponseSchema",
	"questionEnvelopeResponseSchema",
	"questionListEnvelopeResponseSchema",
	"questionResultsEnvelopeResponseSchema",
];

describe("the response bodies over the envelopes", () => {
	it("carry envelopes under the plain names", () => {
		expectTypeOf<QuestionResponse>().toEqualTypeOf<{ question: QuestionEnvelope }>();
		expectTypeOf<QuestionListResponse>().toEqualTypeOf<{ questions: QuestionEnvelope[] }>();
		expectTypeOf<CurrentQuestionResponse["question"]>().toEqualTypeOf<StudentQuestionEnvelope | null>();
		expectTypeOf<CurrentQuestionResponse["answer"]>().toEqualTypeOf<AnswerEnvelope | null>();
		expectTypeOf<CurrentQuestionResponse["feedback"]>().toEqualTypeOf<QuestionFeedbackEnvelope | null>();
		expectTypeOf<SubmitResponseResponse["answer"]>().toEqualTypeOf<AnswerEnvelope>();
		expectTypeOf<QuestionResultsResponse>().toEqualTypeOf<{ results: QuestionResultsEnvelope; question: QuestionEnvelope }>();
	});

	it.each(DUPLICATE_NAMES)("export no %s beside its plain namesake", (name) => {
		expect((shared as unknown as Record<string, unknown>)[name]).toBeUndefined();
	});

	it("parse a question of a type core has never heard of", () => {
		expect(questionResponseSchema.parse({ question: storedQuestion })).toEqual({ question: storedQuestion });
		expect(questionListResponseSchema.parse({ questions: [storedQuestion] })).toEqual({ questions: [storedQuestion] });
	});

	it("parse the student's current question, and all four nulls between questions", () => {
		const current = {
			question: { id: QUESTION_ID, type: "org.example.short", prompt: "What is the capital of France?", content: {} },
			phase: "open",
			answer: { type: "org.example.short", text: "Paris" },
			feedback: null,
		};

		expect(currentQuestionResponseSchema.parse(current)).toEqual(current);
		expect(currentQuestionResponseSchema.parse({ question: null, phase: null, answer: null, feedback: null })).toEqual({
			question: null,
			phase: null,
			answer: null,
			feedback: null,
		});
	});

	it("parse the stored answer and when", () => {
		const stored = { answer: { type: "org.example.short", text: "Paris" }, updatedAt: NOW };

		expect(submitResponseResponseSchema.parse(stored)).toEqual(stored);
		expect(submitResponseResponseSchema.safeParse({ answer: stored.answer }).success).toBe(false);
	});

	it("parse a question's results beside the question as the session showed it", () => {
		const body = {
			results: {
				type: "org.example.short",
				sessionId: SESSION_ID,
				questionId: QUESTION_ID,
				version: 3,
				responseCount: 1,
				answers: [{ text: "Paris", count: 1 }],
			},
			question: storedQuestion,
		};

		expect(questionResultsResponseSchema.safeParse(body).success).toBe(true);
		expect(questionResultsResponseSchema.safeParse({ results: body.results }).success).toBe(false);
	});
});
