import axios from "axios";
import { describe, expect, test } from "vitest";
import * as sessionsApi from "../../../src/api/sessions";
import { type MockedAxios, mcqQuestion, uuid } from "../../questionFixtures";
import { httpError } from "../../utils";

// The client of the review page's list (F17, criteria 3 and 7): one call,
// parsed with the shared schema. The module is imported as a namespace so a
// missing export fails only these tests.

const mockedAxios = axios as unknown as MockedAxios;

const SESSION_ID = uuid(900);
const answered = { question: mcqQuestion(1), unreadable: false, deleted: false, responseCount: 3, shownOrder: 1, positionWhenShown: 0 };
const removed = { question: mcqQuestion(2), unreadable: false, deleted: true, responseCount: 0, shownOrder: 2, positionWhenShown: 1 };

describe("sessions API client: the questions a session showed", () => {
	test("listSessionQuestions reads the session's questions and returns them as given", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [answered, removed] } });

		await expect(sessionsApi.listSessionQuestions(SESSION_ID)).resolves.toEqual([answered, removed]);
		expect(mockedAxios.get).toHaveBeenCalledWith(`/api/sessions/${SESSION_ID}/questions`, expect.objectContaining({ headers: { Accept: "application/json" } }));
	});

	test("an empty list is an empty array", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [] } });

		await expect(sessionsApi.listSessionQuestions(SESSION_ID)).resolves.toEqual([]);
	});

	test("encodes the session id", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [] } });
		await sessionsApi.listSessionQuestions("a/b");

		expect(mockedAxios.get).toHaveBeenLastCalledWith("/api/sessions/a%2Fb/questions", expect.anything());
	});

	test("keeps a question of a type this app does not have, and one that needs a newer plugin", async () => {
		const unknown = { question: { ...mcqQuestion(3), type: "org.example.not-installed", content: { anything: true } }, unreadable: false, deleted: false, responseCount: 1, shownOrder: 3, positionWhenShown: 2 };
		const newer = { question: { ...mcqQuestion(4), needsNewerPlugin: true, content: { shape: "from the future" } }, unreadable: false, deleted: false, responseCount: 0, shownOrder: 4, positionWhenShown: 3 };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [unknown, newer] } });

		await expect(sessionsApi.listSessionQuestions(SESSION_ID)).resolves.toEqual([unknown, newer]);
	});

	test("rejects a body that is not the contract's", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [{ question: mcqQuestion(1), responseCount: 1 }] } });
		await expect(sessionsApi.listSessionQuestions(SESSION_ID)).rejects.toBeInstanceOf(Error);

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: {} });
		await expect(sessionsApi.listSessionQuestions(SESSION_ID)).rejects.toBeInstanceOf(Error);
	});

	test("rejects with the API's 404 for a session that is not the instructor's", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(404, { error: "Not found." }));

		await expect(sessionsApi.listSessionQuestions(SESSION_ID)).rejects.toMatchObject({ response: { status: 404 } });
	});
});
