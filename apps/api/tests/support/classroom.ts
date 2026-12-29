import request, { type Response } from "supertest";
import { expect } from "vitest";
import { collectionResponseSchema, errorResponseSchema, type Session, sessionResponseSchema } from "@engageed/shared";
import type { SignedInInstructor } from "./collections";
import { PARTICIPANT_COOKIE_NAME, participantToken } from "./participants";

/*
 * F15, slice servers: what an instructor and a student do over HTTP. Each
 * step names the replica it is sent to by its address, so one lesson can
 * cross several.
 */

export type StoredQuestion = { id: string; type: string; prompt: string; content: unknown };

export function expectJsonError(res: Response, status: number, message?: string): void {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

export async function newCollection(url: string, who: SignedInInstructor, title = "Feedback"): Promise<string> {
	const res = await request(url).post("/api/collections").set("Cookie", who.cookie).send({ title });
	expect(res.status, res.text).toBe(201);
	return collectionResponseSchema.parse(res.body).collection.id;
}

export function questionsPath(collectionId: string, questionId?: string): string {
	return `/api/collections/${collectionId}/questions${questionId === undefined ? "" : `/${questionId}`}`;
}

export function createQuestion(url: string, who: SignedInInstructor, collectionId: string, body: object) {
	return request(url).post(questionsPath(collectionId)).set("Cookie", who.cookie).send(body);
}

/** Creates a question as soon as the replica takes one, which is once it has the question's type. */
export async function createdOnceKnown(
	url: string,
	who: SignedInInstructor,
	collectionId: string,
	body: object,
	patience: { timeout: number; interval: number },
): Promise<StoredQuestion> {
	let res: Response | undefined;
	await expect
		.poll(
			async () => {
				res = await createQuestion(url, who, collectionId, body);
				return `${res.status} ${res.body.error ?? ""}`.trim();
			},
			{ ...patience, message: `${url} takes a question of the type` },
		)
		.toBe("201");
	return res?.body.question as StoredQuestion;
}

export function readQuestion(url: string, who: SignedInInstructor, collectionId: string, questionId: string) {
	return request(url).get(questionsPath(collectionId, questionId)).set("Cookie", who.cookie);
}

export function listQuestions(url: string, who: SignedInInstructor, collectionId: string) {
	return request(url).get(questionsPath(collectionId)).set("Cookie", who.cookie);
}

export async function startSession(url: string, who: SignedInInstructor, collectionId: string): Promise<Session> {
	const res = await request(url).post(`/api/collections/${collectionId}/sessions`).set("Cookie", who.cookie).send({});
	expect(res.status, res.text).toBe(201);
	return sessionResponseSchema.parse(res.body).session;
}

export function openQuestion(url: string, who: SignedInInstructor, sessionId: string, questionId: string | null) {
	return request(url).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
}

export async function closeAndReveal(url: string, who: SignedInInstructor, sessionId: string, questionId: string): Promise<void> {
	const closed = await request(url).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send({ questionId });
	expect(closed.status, closed.text).toBe(200);
	const revealed = await request(url)
		.put(`/api/sessions/${sessionId}/answer-revealed`)
		.set("Cookie", who.cookie)
		.send({ questionId, revealed: true });
	expect(revealed.status, revealed.text).toBe(200);
}

export function readResults(url: string, who: SignedInInstructor, sessionId: string, questionId: string) {
	return request(url).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", who.cookie);
}

/** Joins a session as a student and gives the cookie to send from then on. */
export async function join(url: string, { joinCode }: Pick<Session, "joinCode">, displayName: string): Promise<string> {
	const res = await request(url).post("/api/participants").send({ joinCode, displayName });
	expect(res.status, res.text).toBe(201);
	return `${PARTICIPANT_COOKIE_NAME}=${participantToken(res)}`;
}

export function currentQuestion(url: string, student: string) {
	return request(url).get("/api/participants/me/question").set("Cookie", student);
}

export function sendAnswer(url: string, student: string, questionId: string, answer: object) {
	return request(url).put("/api/participants/me/response").set("Cookie", student).send({ questionId, answer });
}

export function previewAnswer(url: string, student: string, questionId: string, latex = "x+1") {
	return request(url).post("/api/participants/me/preview").set("Cookie", student).send({ questionId, latex });
}
