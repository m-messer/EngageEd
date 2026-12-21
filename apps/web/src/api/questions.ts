/**
 * api/questions.ts
 *
 * The questions of one of the instructor's collections. Like the collections
 * calls, each needs the session cookie, sends JSON and parses the response
 * with the shared envelopes and each installed type's own schema (ADR-015),
 * so a body that is not the contract's shape rejects instead of reaching a
 * page, while a question of a type this app does not have comes back as it
 * is. Failures reject with the axios error; use
 * `errorStatus` and `errorMessage` from `./client` to read them.
 */

import {
	type QuestionEnvelopeResponse,
	questionEnvelopeResponseSchema,
	type QuestionInputEnvelope,
	type QuestionListEnvelopeResponse,
	questionListEnvelopeResponseSchema,
	type ReorderQuestionsRequest,
} from "@engageed/shared";
import axios from "axios";
import { JSON_READ, JSON_REQUEST } from "./client";
import { collectionUrl } from "./collections";
import { parseQuestion } from "./envelopes";

type Question = QuestionEnvelopeResponse["question"];
type QuestionList = QuestionListEnvelopeResponse["questions"];

/** Every question in a list, parsed with the shared envelope response schema and then each by its type. */
function parseQuestionList(data: unknown): QuestionList {
	return questionListEnvelopeResponseSchema.parse(data).questions.map(parseQuestion);
}

/** One question, parsed with the shared envelope response schema and then by its type. */
function parseQuestionBody(data: unknown): Question {
	return parseQuestion(questionEnvelopeResponseSchema.parse(data).question);
}

/** `/api/collections/:collectionId/questions`. */
export function questionsUrl(collectionId: string): string {
	return `${collectionUrl(collectionId)}/questions`;
}

/** `/api/collections/:collectionId/questions/:questionId`. */
export function questionUrl(collectionId: string, questionId: string): string {
	return `${questionsUrl(collectionId)}/${encodeURIComponent(questionId)}`;
}

/** `GET …/questions`: every question in the collection, in position order. 404 when the collection is not the instructor's. */
export async function listQuestions(collectionId: string): Promise<QuestionList> {
	const response = await axios.get(questionsUrl(collectionId), JSON_READ);
	return parseQuestionList(response.data);
}

/** `POST …/questions`: the new question goes last. 409 when the collection is full. */
export async function createQuestion(collectionId: string, body: QuestionInputEnvelope): Promise<Question> {
	const response = await axios.post(questionsUrl(collectionId), body, JSON_REQUEST);
	return parseQuestionBody(response.data);
}

/** `GET …/questions/:questionId`. */
export async function getQuestion(collectionId: string, questionId: string): Promise<Question> {
	const response = await axios.get(questionUrl(collectionId, questionId), JSON_READ);
	return parseQuestionBody(response.data);
}

/**
 * `PUT …/questions/:questionId`: replaces the whole question. Options kept
 * from the stored question carry their `id`. 409 while it is open in a live session.
 */
export async function updateQuestion(collectionId: string, questionId: string, body: QuestionInputEnvelope): Promise<Question> {
	const response = await axios.put(questionUrl(collectionId, questionId), body, JSON_REQUEST);
	return parseQuestionBody(response.data);
}

/**
 * `DELETE …/questions/:questionId`, with an empty JSON body so the request
 * carries the JSON content type the API requires. 409 when it has responses
 * or is open in a session.
 */
export async function deleteQuestion(collectionId: string, questionId: string): Promise<void> {
	await axios.delete(questionUrl(collectionId, questionId), { ...JSON_REQUEST, data: {} });
}

/**
 * `PUT …/questions/order`: every question's id, once each, in the new order.
 * Resolves with the questions in that order. 409 when the collection's
 * questions changed since the list was loaded.
 */
export async function reorderQuestions(collectionId: string, questionIds: ReorderQuestionsRequest["questionIds"]): Promise<QuestionList> {
	const body: ReorderQuestionsRequest = { questionIds: [...questionIds] };
	const response = await axios.put(`${questionsUrl(collectionId)}/order`, body, JSON_REQUEST);
	return parseQuestionList(response.data);
}
