import axios from "axios";
import { describe, expect, test } from "vitest";
import { closeQuestion, endSession, getQuestionResults, getSession, getSessionPins, setAnswerRevealed, setCurrentQuestion, startSession } from "../../../src/api/sessions";
import { type MockedAxios, mcqQuestion, uuid, week3 } from "../../questionFixtures";
import { httpError } from "../../utils";

const mockedAxios = axios as unknown as MockedAxios;

const session = {
	id: uuid(900),
	collectionId: week3.id,
	collectionTitle: week3.title,
	joinCode: "K7PX3M",
	status: "live",
	currentQuestionId: null,
	questionPhase: null,
	answerRevealed: false,
	startedAt: "2026-11-17T10:00:00.000Z",
	endedAt: null,
	updatedAt: "2026-11-17T10:00:00.000Z",
};

const json = expect.objectContaining({
	headers: expect.objectContaining({ "Content-Type": "application/json" }),
});

describe("sessions API client", () => {
	test("startSession posts {} to the collection's sessions and returns the parsed session", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { session } });

		await expect(startSession(week3.id)).resolves.toEqual(session);
		expect(mockedAxios.post).toHaveBeenCalledWith(`/api/collections/${week3.id}/sessions`, {}, json);
	});

	test("getSession reads one session and encodes its id", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { session } });

		await expect(getSession(session.id)).resolves.toEqual(session);
		expect(mockedAxios.get).toHaveBeenCalledWith(`/api/sessions/${session.id}`, expect.objectContaining({ headers: { Accept: "application/json" } }));
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { session } });
		await getSession("a/b");
		expect(mockedAxios.get).toHaveBeenLastCalledWith("/api/sessions/a%2Fb", expect.anything());
	});

	test("setCurrentQuestion puts the question id, or null to close", async () => {
		const opened = { ...session, currentQuestionId: uuid(1), questionPhase: "open" };
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: opened } });
		await expect(setCurrentQuestion(session.id, uuid(1))).resolves.toEqual(opened);
		expect(mockedAxios.put).toHaveBeenLastCalledWith(`/api/sessions/${session.id}/current-question`, { questionId: uuid(1) }, json);

		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session } });
		await setCurrentQuestion(session.id, null);
		expect(mockedAxios.put).toHaveBeenLastCalledWith(`/api/sessions/${session.id}/current-question`, { questionId: null }, json);
	});

	test("closeQuestion posts the question id to close-question and returns the session with the question still on screen", async () => {
		const closed = { ...session, currentQuestionId: uuid(1), questionPhase: "closed", answerRevealed: true };
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { session: closed } });

		await expect(closeQuestion(session.id, uuid(1))).resolves.toEqual(closed);
		expect(mockedAxios.post).toHaveBeenCalledWith(`/api/sessions/${session.id}/close-question`, { questionId: uuid(1) }, json);
	});

	test("setAnswerRevealed puts { questionId, revealed } to answer-revealed and returns the session", async () => {
		const revealed = { ...session, currentQuestionId: uuid(1), questionPhase: "closed", answerRevealed: true };
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: revealed } });
		await expect(setAnswerRevealed(session.id, uuid(1), true)).resolves.toEqual(revealed);
		expect(mockedAxios.put).toHaveBeenLastCalledWith(`/api/sessions/${session.id}/answer-revealed`, { questionId: uuid(1), revealed: true }, json);

		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: { ...revealed, answerRevealed: false } } });
		await setAnswerRevealed(session.id, uuid(1), false);
		expect(mockedAxios.put).toHaveBeenLastCalledWith(`/api/sessions/${session.id}/answer-revealed`, { questionId: uuid(1), revealed: false }, json);
	});

	test("closeQuestion and setAnswerRevealed reject with the API's 409", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(409, { error: "There is no open question to close." }));
		await expect(closeQuestion(session.id, uuid(1))).rejects.toMatchObject({ response: { status: 409 } });
		mockedAxios.put.mockRejectedValueOnce(httpError(409, { error: "Not closed." }));
		await expect(setAnswerRevealed(session.id, uuid(1), true)).rejects.toMatchObject({ response: { status: 409 } });
	});

	test("endSession posts {} and returns the ended session", async () => {
		const ended = { ...session, status: "ended", endedAt: "2026-11-17T11:00:00.000Z" };
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { session: ended } });

		await expect(endSession(session.id)).resolves.toEqual(ended);
		expect(mockedAxios.post).toHaveBeenCalledWith(`/api/sessions/${session.id}/end`, {}, json);
	});

	test("getQuestionResults reads a question's results in the session and returns them parsed, with the question as the session showed it", async () => {
		const results = { sessionId: session.id, questionId: uuid(1), version: 3, responseCount: 2, type: "io.github.m-messer.engageed.mcq", options: [{ optionId: uuid(11), count: 2 }] };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { results, question: mcqQuestion(1) } });

		await expect(getQuestionResults(session.id, uuid(1))).resolves.toEqual({ results, question: mcqQuestion(1) });
		expect(mockedAxios.get).toHaveBeenCalledWith(
			`/api/sessions/${session.id}/questions/${uuid(1)}/results`,
			expect.objectContaining({ headers: { Accept: "application/json" } }),
		);
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { results: { ...results, version: -1 }, question: mcqQuestion(1) } });
		await expect(getQuestionResults(session.id, uuid(1))).rejects.toThrow();
	});

	test("getQuestionResults parses envelopes, so the results and question of a type this app does not have come back as they are (B7, ADR-015)", async () => {
		const question = { ...mcqQuestion(1), type: "org.example.hologram", content: { beams: 3 } };
		const results = { sessionId: session.id, questionId: question.id, version: 3, responseCount: 2, type: "org.example.hologram", beams: [1, 1] };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { results, question } });

		await expect(getQuestionResults(session.id, question.id)).resolves.toEqual({ results, question });

		// The fields every result has are still checked.
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { results: { ...results, responseCount: -1 }, question } });
		await expect(getQuestionResults(session.id, question.id)).rejects.toThrow();
	});

	test("getSessionPins reads the session's pins and returns them parsed", async () => {
		const pins = [{ questionId: uuid(1), editedSincePinned: true, answeredInSession: false }];
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { pins } });

		await expect(getSessionPins(session.id)).resolves.toEqual(pins);
		expect(mockedAxios.get).toHaveBeenCalledWith(
			`/api/sessions/${session.id}/pins`,
			expect.objectContaining({ headers: { Accept: "application/json" } }),
		);
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { pins: [{ questionId: uuid(1) }] } });
		await expect(getSessionPins(session.id)).rejects.toThrow();
	});

	test("a body that is not the contract's shape rejects", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { session: { ...session, status: "draft" } } });

		await expect(getSession(session.id)).rejects.toThrow();
	});

	test("failures reject with the axios error", async () => {
		const error = httpError(404, { error: "Session not found." });
		mockedAxios.get.mockRejectedValueOnce(error);

		await expect(getSession(session.id)).rejects.toBe(error);
	});
});
