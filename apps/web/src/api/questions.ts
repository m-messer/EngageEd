/**
 * api/questions.ts
 *
 * The questions of one of the instructor's collections. Like the collections
 * calls, each needs the session cookie, sends JSON and parses the response
 * with the shared schemas, so a body that is not the contract's shape rejects
 * instead of reaching a page. Failures reject with the axios error; use
 * `errorStatus` and `errorMessage` from `./client` to read them.
 */

import {
	type CreateQuestionRequest,
	type Question,
	questionListResponseSchema,
	questionResponseSchema,
	type ReorderQuestionsRequest,
	type UpdateQuestionRequest,
} from "@engageed/shared";
import axios from "axios";
import { JSON_READ, JSON_REQUEST } from "./client";
import { collectionUrl } from "./collections";

/** `/api/collections/:collectionId/questions`. */
export function questionsUrl(collectionId: string): string {
	return `${collectionUrl(collectionId)}/questions`;
}

/** `/api/collections/:collectionId/questions/:questionId`. */
export function questionUrl(collectionId: string, questionId: string): string {
	return `${questionsUrl(collectionId)}/${encodeURIComponent(questionId)}`;
}

/** `GET …/questions`: every question in the collection, in position order. 404 when the collection is not the instructor's. */
export async function listQuestions(collectionId: string): Promise<Question[]> {
	const response = await axios.get(questionsUrl(collectionId), JSON_READ);
	return questionListResponseSchema.parse(response.data).questions;
}

/** `POST …/questions`: the new question goes last. 409 when the collection is full. */
export async function createQuestion(collectionId: string, body: CreateQuestionRequest): Promise<Question> {
	const response = await axios.post(questionsUrl(collectionId), body, JSON_REQUEST);
	return questionResponseSchema.parse(response.data).question;
}

/** `GET …/questions/:questionId`. */
export async function getQuestion(collectionId: string, questionId: string): Promise<Question> {
	const response = await axios.get(questionUrl(collectionId, questionId), JSON_READ);
	return questionResponseSchema.parse(response.data).question;
}

/**
 * `PUT …/questions/:questionId`: replaces the whole question. Options kept
 * from the stored question carry their `id`. 409 while it is open in a live session.
 */
export async function updateQuestion(collectionId: string, questionId: string, body: UpdateQuestionRequest): Promise<Question> {
	const response = await axios.put(questionUrl(collectionId, questionId), body, JSON_REQUEST);
	return questionResponseSchema.parse(response.data).question;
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
export async function reorderQuestions(collectionId: string, questionIds: ReorderQuestionsRequest["questionIds"]): Promise<Question[]> {
	const body: ReorderQuestionsRequest = { questionIds: [...questionIds] };
	const response = await axios.put(`${questionsUrl(collectionId)}/order`, body, JSON_REQUEST);
	return questionListResponseSchema.parse(response.data).questions;
}
