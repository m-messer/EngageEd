import axios from "axios";
import { describe, expect, test } from "vitest";
import { currentQuestion, fetchParticipant, joinSession, submitResponse } from "../../../src/api/participants";
import type { MockedAxios } from "../../questionFixtures";
import { httpError, networkError } from "../../utils";

const mockedAxios = axios as unknown as MockedAxios;

const joined = {
	participant: { id: "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b", displayName: "Sam" },
	session: {
		sessionId: "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35",
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		updatedAt: "2026-11-19T10:00:00.000Z",
		joinCode: "K7PX3M",
		collectionTitle: "Week 3 quiz",
	},
};

describe("participants API client", () => {
	test("joinSession posts the request as JSON and returns the parsed participant and session", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: joined });

		await expect(joinSession({ joinCode: "K7PX3M", displayName: "Sam" })).resolves.toEqual(joined);
		expect(mockedAxios.post).toHaveBeenCalledWith(
			"/api/participants",
			{ joinCode: "K7PX3M", displayName: "Sam" },
			expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) }),
		);
	});

	test("joinSession rejects with the axios error when the API refuses", async () => {
		const error = httpError(404, { error: "No live session has that join code." }, "/api/participants");
		mockedAxios.post.mockRejectedValueOnce(error);

		await expect(joinSession({ joinCode: "ZZZZZZ", displayName: "Sam" })).rejects.toBe(error);
	});

	test("fetchParticipant returns who the browser joined as", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: joined });

		await expect(fetchParticipant()).resolves.toEqual(joined);
		expect(mockedAxios.get).toHaveBeenCalledWith("/api/participants/me", expect.anything());
	});

	test("fetchParticipant resolves to null on 401: the browser has not joined", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(401, { error: "You have not joined a session." }, "/api/participants/me"));

		await expect(fetchParticipant()).resolves.toBeNull();
	});

	test("fetchParticipant rejects on any other failure", async () => {
		const error = networkError("/api/participants/me");
		mockedAxios.get.mockRejectedValueOnce(error);

		await expect(fetchParticipant()).rejects.toBe(error);
	});

	const question = {
		id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
		type: "mcq",
		prompt: "Capital of France?",
		content: { allowMultiple: false, options: [{ id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", text: "Paris" }] },
	};
	const answer = { type: "mcq" as const, optionIds: ["1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"] };

	test("currentQuestion reads the open question and this participant's answer", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question, phase: "open", answer, feedback: null } });

		await expect(currentQuestion()).resolves.toEqual({ question, phase: "open", answer, feedback: null });
		expect(mockedAxios.get).toHaveBeenCalledWith("/api/participants/me/question", expect.anything());
	});

	test("currentQuestion rejects on failure", async () => {
		const error = networkError("/api/participants/me/question");
		mockedAxios.get.mockRejectedValueOnce(error);

		await expect(currentQuestion()).rejects.toBe(error);
	});

	test("submitResponse PUTs the answer as JSON and returns the stored answer", async () => {
		const stored = { answer, updatedAt: "2026-11-19T10:00:01.000Z" };
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: stored });
		const request = { questionId: question.id, answer };

		await expect(submitResponse(request)).resolves.toEqual(stored);
		expect(mockedAxios.put).toHaveBeenCalledWith(
			"/api/participants/me/response",
			request,
			expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) }),
		);
	});
});
