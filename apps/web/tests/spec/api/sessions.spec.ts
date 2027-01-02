import axios from "axios";
import { describe, expect, test } from "vitest";
import * as sessionsApi from "../../../src/api/sessions";
import { closeQuestion, endSession, getQuestionResults, getSession, getSessionPins, setAnswerRevealed, setCurrentQuestion, setResultsShown, startSession } from "../../../src/api/sessions";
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
	resultsShown: false,
	startedAt: "2026-11-17T10:00:00.000Z",
	endedAt: null,
	updatedAt: "2026-11-17T10:00:00.000Z",
	qa: { enabled: false, perMinute: 5 },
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

	test("setResultsShown puts { questionId, shown } to results-shown as JSON and returns the parsed session (F19)", async () => {
		const shown = { ...session, currentQuestionId: uuid(1), questionPhase: "open", resultsShown: true };
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: shown } });
		await expect(setResultsShown(session.id, uuid(1), true)).resolves.toEqual(shown);
		expect(mockedAxios.put).toHaveBeenLastCalledWith(`/api/sessions/${session.id}/results-shown`, { questionId: uuid(1), shown: true }, json);

		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: { ...shown, resultsShown: false } } });
		await expect(setResultsShown("a/b", uuid(1), false)).resolves.toMatchObject({ resultsShown: false });
		expect(mockedAxios.put).toHaveBeenLastCalledWith("/api/sessions/a%2Fb/results-shown", { questionId: uuid(1), shown: false }, json);
	});

	test("setResultsShown rejects with the API's 409, and on a reply that is not a session (F19)", async () => {
		mockedAxios.put.mockRejectedValueOnce(httpError(409, { error: "That question is no longer on screen." }));
		await expect(setResultsShown(session.id, uuid(1), true)).rejects.toMatchObject({ response: { status: 409 } });

		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: { ...session, resultsShown: "yes" } } });
		await expect(setResultsShown(session.id, uuid(1), true)).rejects.toThrow();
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

describe("sessions API client: session history", () => {
	const summary = {
		id: uuid(901),
		status: "ended",
		startedAt: "2026-11-17T10:00:00.000Z",
		endedAt: "2026-11-17T10:45:00.000Z",
		participantCount: 12,
		shownQuestionCount: 4,
	};

	/** The URL and query the last GET asked for, however the client spelled the query. */
	function lastRequest(): { path: string, query: URLSearchParams } {
		const [url, config] = mockedAxios.get.mock.calls.at(-1) as [string, { params?: Record<string, string> } | undefined];
		const parsed = new URL(url, "http://localhost");
		const query = new URLSearchParams(parsed.search);
		for (const [key, value] of Object.entries(config?.params ?? {})) {
			if (value !== undefined) {
				query.set(key, value);
			}
		}
		return { path: parsed.pathname, query };
	}

	test("listSessionHistory reads the collection's sessions without a cursor and returns them parsed", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { sessions: [summary], nextCursor: "abc" } });

		await expect(sessionsApi.listSessionHistory(week3.id)).resolves.toEqual({ sessions: [summary], nextCursor: "abc" });
		const { path, query } = lastRequest();
		expect(path).toBe(`/api/collections/${week3.id}/sessions`);
		expect(query.has("cursor")).toBe(false);
	});

	test("listSessionHistory passes the cursor back as it came", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { sessions: [], nextCursor: null } });

		await expect(sessionsApi.listSessionHistory(week3.id, "a b/c+d")).resolves.toEqual({ sessions: [], nextCursor: null });
		expect(lastRequest().query.get("cursor")).toBe("a b/c+d");
	});

	test("listSessionHistory rejects a body that is not the contract's shape", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { sessions: [{ ...summary, participantCount: -1 }], nextCursor: null } });

		await expect(sessionsApi.listSessionHistory(week3.id)).rejects.toThrow();
	});

	test("listSessionHistory rejects with the API's 400 and 404", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(400, { error: "That page of sessions could not be found. Reload the list." }));
		await expect(sessionsApi.listSessionHistory(week3.id, "bad")).rejects.toMatchObject({ response: { status: 400 } });
		mockedAxios.get.mockRejectedValueOnce(httpError(404, { error: "Collection not found." }));
		await expect(sessionsApi.listSessionHistory(week3.id)).rejects.toMatchObject({ response: { status: 404 } });
	});
});

// F18 Q&A, slice web-instructor: the instructor's calls for a session's Q&A,
// written from packages/shared/src/qa.ts before they exist. They are read off
// the module when each test runs, so a missing one fails that test by name
// rather than breaking the file's import.
describe("sessions API client: the session's Q&A", () => {
	const QA_URL = `/api/sessions/${session.id}/qa`;
	const question = { id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", text: "Why?", askedAt: "2026-11-19T10:00:05.000Z", questionId: null };
	const inSlot = { ...question, id: "16fd2706-8baf-433b-82eb-8c7fada847da", questionId: uuid(2) };

	interface QaClient {
		setSessionQa(sessionId: string, settings: { enabled: boolean, perMinute: number }): Promise<unknown>;
		listSessionQa(sessionId: string): Promise<unknown>;
	}

	/** The module's Q&A calls, or a failure naming the first one it lacks. */
	function qaClient(): QaClient {
		const exported = sessionsApi as unknown as Record<string, unknown>;
		for (const name of ["setSessionQa", "listSessionQa"]) {
			expect(exported[name], `src/api/sessions exports ${name}`).toBeTypeOf("function");
		}
		return exported as unknown as QaClient;
	}

	test("setSessionQa puts { enabled, perMinute } as JSON to the session's qa and returns the parsed session", async () => {
		const { setSessionQa } = qaClient();
		const updated = { ...session, qa: { enabled: true, perMinute: 12 } };
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: updated } });

		await expect(setSessionQa(session.id, { enabled: true, perMinute: 12 })).resolves.toEqual(updated);
		expect(mockedAxios.put).toHaveBeenLastCalledWith(QA_URL, { enabled: true, perMinute: 12 }, json);
	});

	test("setSessionQa encodes the session's id", async () => {
		const { setSessionQa } = qaClient();
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session } });

		await setSessionQa("a/b", { enabled: false, perMinute: 5 });
		expect(mockedAxios.put).toHaveBeenLastCalledWith("/api/sessions/a%2Fb/qa", { enabled: false, perMinute: 5 }, json);
	});

	test("setSessionQa rejects a session that is not the contract's", async () => {
		const { setSessionQa } = qaClient();
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: { ...session, qa: { enabled: true, perMinute: 31 } } } });

		await expect(setSessionQa(session.id, { enabled: true, perMinute: 5 })).rejects.toBeTruthy();
	});

	test("setSessionQa rejects with the axios error, so the caller can show the API's 409", async () => {
		const { setSessionQa } = qaClient();
		const error = httpError(409, { error: "This session has ended." }, QA_URL);
		mockedAxios.put.mockRejectedValueOnce(error);

		await expect(setSessionQa(session.id, { enabled: true, perMinute: 5 })).rejects.toBe(error);
	});

	test("listSessionQa reads GET …/qa and returns its questions, parsed", async () => {
		const { listSessionQa } = qaClient();
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [question, inSlot] } });

		await expect(listSessionQa(session.id)).resolves.toEqual([question, inSlot]);
		expect(mockedAxios.get).toHaveBeenLastCalledWith(QA_URL, expect.objectContaining({ headers: { Accept: "application/json" } }));
	});

	test("listSessionQa rejects a body that is not the contract's", async () => {
		const { listSessionQa } = qaClient();
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [{ ...question, questionId: "not-a-uuid" }] } });

		await expect(listSessionQa(session.id)).rejects.toBeTruthy();
	});

	test("listSessionQa rejects with the axios error on a 404", async () => {
		const { listSessionQa } = qaClient();
		const error = httpError(404, { error: "Session not found." }, QA_URL);
		mockedAxios.get.mockRejectedValueOnce(error);

		await expect(listSessionQa(session.id)).rejects.toBe(error);
	});
});
