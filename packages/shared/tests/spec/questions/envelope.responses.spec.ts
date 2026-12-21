import { describe, expect, expectTypeOf, it } from "vitest";
import {
	type CurrentQuestionEnvelopeResponse,
	type CurrentQuestionResponse,
	currentQuestionEnvelopeResponseSchema,
	type QuestionEnvelopeResponse,
	questionEnvelopeResponseSchema,
	type QuestionListEnvelopeResponse,
	questionListEnvelopeResponseSchema,
	type QuestionListResponse,
	type QuestionResponse,
	type QuestionResultsEnvelopeResponse,
	questionResultsEnvelopeResponseSchema,
	type QuestionResultsResponse,
	type SubmitResponseEnvelopeResponse,
	submitResponseEnvelopeResponseSchema,
	type SubmitResponseResponse,
} from "../../../src/index.js";

/*
 * The response bodies over the envelopes (ADR-015): what the API sends for
 * a question of any installed type. Each is the body its union-based
 * namesake describes for the first-party types, so every body that fits the
 * union fits the envelope, and the web app can parse either until the
 * unions retire.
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

describe("the envelope response bodies", () => {
	it("hold every union-based body they stand beside", () => {
		expectTypeOf<QuestionResponse>().toExtend<QuestionEnvelopeResponse>();
		expectTypeOf<QuestionListResponse>().toExtend<QuestionListEnvelopeResponse>();
		expectTypeOf<CurrentQuestionResponse>().toExtend<CurrentQuestionEnvelopeResponse>();
		expectTypeOf<SubmitResponseResponse>().toExtend<SubmitResponseEnvelopeResponse>();
		expectTypeOf<QuestionResultsResponse>().toExtend<QuestionResultsEnvelopeResponse>();
	});

	it("parse a question of a type core has never heard of", () => {
		expect(questionEnvelopeResponseSchema.parse({ question: storedQuestion })).toEqual({ question: storedQuestion });
		expect(questionListEnvelopeResponseSchema.parse({ questions: [storedQuestion] })).toEqual({ questions: [storedQuestion] });
	});

	it("parse the student's current question, and all four nulls between questions", () => {
		const current = {
			question: { id: QUESTION_ID, type: "org.example.short", prompt: "What is the capital of France?", content: {} },
			phase: "open",
			answer: { type: "org.example.short", text: "Paris" },
			feedback: null,
		};

		expect(currentQuestionEnvelopeResponseSchema.parse(current)).toEqual(current);
		expect(currentQuestionEnvelopeResponseSchema.parse({ question: null, phase: null, answer: null, feedback: null })).toEqual({
			question: null,
			phase: null,
			answer: null,
			feedback: null,
		});
	});

	it("parse the stored answer and when", () => {
		const stored = { answer: { type: "org.example.short", text: "Paris" }, updatedAt: NOW };

		expect(submitResponseEnvelopeResponseSchema.parse(stored)).toEqual(stored);
		expect(submitResponseEnvelopeResponseSchema.safeParse({ answer: stored.answer }).success).toBe(false);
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

		expect(questionResultsEnvelopeResponseSchema.safeParse(body).success).toBe(true);
		expect(questionResultsEnvelopeResponseSchema.safeParse({ results: body.results }).success).toBe(false);
	});
});
