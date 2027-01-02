import axios from "axios";
import { beforeEach, describe, expect, test } from "vitest";
import { QA_CLOSED, QA_QUESTION_NOT_FOUND, tooManyQaQuestions } from "@engageed/shared";
import { errorMessage } from "../../../src/api/client";
import * as participantsApi from "../../../src/api/participants";
import { currentQuestion, fetchParticipant, joinSession, previewAnswer, submitResponse } from "../../../src/api/participants";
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
		resultsShown: false,
		updatedAt: "2026-11-19T10:00:00.000Z",
		qa: { open: false, slot: false, perMinute: 5 },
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
		type: "io.github.m-messer.engageed.mcq",
		prompt: "Capital of France?",
		content: { allowMultiple: false, options: [{ id: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", text: "Paris" }] },
	};
	const answer = { type: "io.github.m-messer.engageed.mcq" as const, optionIds: ["1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed"] };

	test("currentQuestion reads the open question and this participant's answer", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question, phase: "open", answer, feedback: null } });

		await expect(currentQuestion()).resolves.toEqual({ question, phase: "open", answer, feedback: null });
		expect(mockedAxios.get).toHaveBeenCalledWith("/api/participants/me/question", expect.anything());
	});

	test("currentQuestion parses the envelope, so a question of a type this app does not have comes back as it is (B7, ADR-015)", async () => {
		const hologram = { id: question.id, type: "org.example.hologram", prompt: "Look at the hologram.", content: { beams: 3 } };
		const ownAnswer = { type: "org.example.hologram", beams: 2 };
		const feedback = { type: "org.example.hologram", verdict: "correct", explanation: "", beams: 3 };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: hologram, phase: "closed", answer: ownAnswer, feedback } });

		await expect(currentQuestion()).resolves.toEqual({ question: hologram, phase: "closed", answer: ownAnswer, feedback });

		// The fields every question and feedback have are still checked.
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: { ...hologram, id: "not-a-uuid" }, phase: "open", answer: null, feedback: null } });
		await expect(currentQuestion()).rejects.toBeTruthy();
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: hologram, phase: "closed", answer: ownAnswer, feedback: { ...feedback, verdict: "brilliant" } } });
		await expect(currentQuestion()).rejects.toBeTruthy();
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

	test("submitResponse parses the stored answer as an envelope, whatever its type (B7, ADR-015)", async () => {
		const stored = { answer: { type: "org.example.hologram", beams: 2 }, updatedAt: "2026-11-19T10:00:01.000Z" };
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: stored });

		await expect(submitResponse({ questionId: question.id, answer: stored.answer } as never)).resolves.toEqual(stored);
	});

	describe("previewAnswer", () => {
		const PREVIEW_URL = "/api/participants/me/preview";
		const questionId = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
		const UNREADABLE = "We can't read this as maths yet. Check for a missing number, bracket or symbol.";

		beforeEach(() => {
			mockedAxios.post.mockReset();
		});

		/** What axios rejects with when a request is aborted through its signal. */
		function canceledError() {
			return Object.assign(new Error("canceled"), { name: "CanceledError", code: "ERR_CANCELED", isAxiosError: true, config: { url: PREVIEW_URL } });
		}

		test("posts the question and the LaTeX as JSON, with the caller's abort signal, and returns a reading", async () => {
			const controller = new AbortController();
			mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { status: "read", latex: "2\\cdot x\\cdot y" } });

			await expect(previewAnswer(questionId, "2xy", controller.signal)).resolves.toEqual({ status: "read", latex: "2\\cdot x\\cdot y" });
			expect(mockedAxios.post).toHaveBeenCalledWith(
				PREVIEW_URL,
				{ questionId, latex: "2xy" },
				expect.objectContaining({
					headers: expect.objectContaining({ "Content-Type": "application/json" }),
					signal: controller.signal,
				}),
			);
		});

		test("returns an unreadable answer with its reason", async () => {
			mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { status: "unreadable", reason: UNREADABLE } });

			await expect(previewAnswer(questionId, "x^", new AbortController().signal)).resolves.toEqual({ status: "unreadable", reason: UNREADABLE });
		});

		test("returns unchecked when the checker could not answer", async () => {
			mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { status: "unchecked" } });

			await expect(previewAnswer(questionId, "x", new AbortController().signal)).resolves.toEqual({ status: "unchecked" });
		});

		test.each([
			[429, { error: "You are checking answers too quickly. Wait a moment and try again." }],
			[503, { error: "The service is unavailable." }],
			[500, { error: "Something went wrong." }],
			[502, undefined],
			[504, undefined],
		])("a %i resolves to unchecked, so the student can still send", async (status, body) => {
			mockedAxios.post.mockRejectedValueOnce(httpError(status, body, PREVIEW_URL));

			await expect(previewAnswer(questionId, "x", new AbortController().signal)).resolves.toEqual({ status: "unchecked" });
		});

		test("a network failure resolves to unchecked", async () => {
			mockedAxios.post.mockRejectedValueOnce(networkError(PREVIEW_URL));

			await expect(previewAnswer(questionId, "x", new AbortController().signal)).resolves.toEqual({ status: "unchecked" });
		});

		test("an abort rejects as the abort, so the caller can ignore it", async () => {
			const aborted = canceledError();
			mockedAxios.post.mockRejectedValueOnce(aborted);

			await expect(previewAnswer(questionId, "x", new AbortController().signal)).rejects.toBe(aborted);
		});

		test.each([
			[409, { error: "This question is closed." }],
			[401, { error: "You have not joined a session." }],
			[400, { error: "This question does not take a maths answer." }],
		])("a %i rejects with the client's error", async (status, body) => {
			const error = httpError(status, body, PREVIEW_URL);
			mockedAxios.post.mockRejectedValueOnce(error);

			await expect(previewAnswer(questionId, "x", new AbortController().signal)).rejects.toBe(error);
		});
	});
});

// F18 Q&A, slice web-student: the student's calls for their own audience
// questions, written from packages/shared/src/qa.ts before they exist. They
// are read off the module when each test runs, so a missing one fails that
// test by name rather than breaking the file's import.
describe("participants API client: the student's Q&A", () => {
	const QA_URL = "/api/participants/me/qa";
	const own = { id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", text: "Why?", askedAt: "2026-11-19T10:00:05.000Z" };

	interface QaClient {
		listOwnQaQuestions(): Promise<unknown>;
		askQaQuestion(text: string): Promise<unknown>;
		withdrawQaQuestion(id: string): Promise<unknown>;
	}

	/** The module's Q&A calls, or a failure naming the first one it lacks. */
	function qaClient(): QaClient {
		const exported = participantsApi as unknown as Record<string, unknown>;
		for (const name of ["listOwnQaQuestions", "askQaQuestion", "withdrawQaQuestion"]) {
			expect(exported[name], `src/api/participants exports ${name}`).toBeTypeOf("function");
		}
		return exported as unknown as QaClient;
	}

	/** A failed request as axios gives it, with the response's headers. */
	function failed(status: number, error: string, headers: Record<string, string> = {}) {
		const rejected = httpError(status, { error }, QA_URL);
		rejected.response.headers = headers;
		return rejected;
	}

	beforeEach(() => {
		mockedAxios.get.mockReset();
		mockedAxios.post.mockReset();
		mockedAxios.delete.mockReset();
	});

	test("listOwnQaQuestions reads GET /api/participants/me/qa and returns the parsed body", async () => {
		const { listOwnQaQuestions } = qaClient();
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [own] } });

		await expect(listOwnQaQuestions()).resolves.toEqual({ questions: [own] });
		expect(mockedAxios.get).toHaveBeenCalledWith(QA_URL, expect.anything());
	});

	test("listOwnQaQuestions rejects a body that is not the contract's", async () => {
		const { listOwnQaQuestions } = qaClient();
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [{ ...own, id: "not-a-uuid" }] } });

		await expect(listOwnQaQuestions()).rejects.toBeTruthy();
	});

	test("listOwnQaQuestions rejects with the axios error on failure", async () => {
		const { listOwnQaQuestions } = qaClient();
		const error = failed(401, "You have not joined a session.");
		mockedAxios.get.mockRejectedValueOnce(error);

		await expect(listOwnQaQuestions()).rejects.toBe(error);
	});

	test("askQaQuestion posts the text as a JSON body and returns the stored question, parsed", async () => {
		const { askQaQuestion } = qaClient();
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: own } });

		await expect(askQaQuestion("Why?")).resolves.toEqual({ question: own });
		expect(mockedAxios.post).toHaveBeenCalledWith(
			QA_URL,
			{ text: "Why?" },
			expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) }),
		);
	});

	test("askQaQuestion rejects a body that is not the contract's", async () => {
		const { askQaQuestion } = qaClient();
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: { ...own, askedAt: "yesterday" } } });

		await expect(askQaQuestion("Why?")).rejects.toBeTruthy();
	});

	test("askQaQuestion rejects with the axios error, so the caller has the server's sentence and Retry-After", async () => {
		const { askQaQuestion } = qaClient();
		const error = failed(429, tooManyQaQuestions(5), { "retry-after": "40" });
		mockedAxios.post.mockRejectedValueOnce(error);

		const rejection = await askQaQuestion("Why?").then(() => undefined, (reason: unknown) => reason);

		expect(rejection).toBe(error);
		expect(errorMessage(rejection)).toBe(tooManyQaQuestions(5));
		expect((rejection as { response: { headers: Record<string, string> } }).response.headers["retry-after"]).toBe("40");
	});

	test("askQaQuestion rejects with the axios error on 409", async () => {
		const { askQaQuestion } = qaClient();
		const error = failed(409, QA_CLOSED);
		mockedAxios.post.mockRejectedValueOnce(error);

		const rejection = await askQaQuestion("Why?").then(() => undefined, (reason: unknown) => reason);

		expect(rejection).toBe(error);
		expect(errorMessage(rejection)).toBe(QA_CLOSED);
	});

	test("withdrawQaQuestion sends DELETE with the id as a JSON body and resolves on 204", async () => {
		const { withdrawQaQuestion } = qaClient();
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });

		await expect(withdrawQaQuestion(own.id)).resolves.toBeUndefined();
		expect(mockedAxios.delete).toHaveBeenCalledWith(
			QA_URL,
			expect.objectContaining({
				data: { id: own.id },
				headers: expect.objectContaining({ "Content-Type": "application/json" }),
			}),
		);
	});

	test("withdrawQaQuestion rejects with the axios error, so the caller can tell a 404 from a 409", async () => {
		const { withdrawQaQuestion } = qaClient();
		const notFound = failed(404, QA_QUESTION_NOT_FOUND);
		mockedAxios.delete.mockRejectedValueOnce(notFound);

		await expect(withdrawQaQuestion(own.id)).rejects.toBe(notFound);
		expect(errorMessage(notFound)).toBe(QA_QUESTION_NOT_FOUND);
	});
});
