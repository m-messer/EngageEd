import axios from "axios";
import { describe, expect, test } from "vitest";
import { errorMessage, errorStatus } from "../../../src/api/client";
import {
	createQuestion,
	deleteQuestion,
	getQuestion,
	listQuestions,
	questionsUrl,
	questionUrl,
	reorderQuestions,
	updateQuestion,
} from "../../../src/api/questions";
import { mcqQuestion, type MockedAxios, uuid, week3 } from "../../questionFixtures";
import { httpError, networkError } from "../../utils";

const mockedAxios = axios as unknown as MockedAxios;

const base = `/api/collections/${week3.id}/questions`;
const q1 = mcqQuestion(1);
const q2 = mcqQuestion(2);

const json = expect.objectContaining({
	headers: expect.objectContaining({ "Content-Type": "application/json" }),
});

describe("questions API client", () => {
	test("URLs are built under the collection and encode ids", () => {
		expect(questionsUrl(week3.id)).toBe(base);
		expect(questionUrl(week3.id, q1.id)).toBe(`${base}/${q1.id}`);
		expect(questionUrl("a/b", "c?d")).toBe("/api/collections/a%2Fb/questions/c%3Fd");
	});

	test("listQuestions GETs the list and returns the parsed questions in order", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [q1, q2] } });

		await expect(listQuestions(week3.id)).resolves.toEqual([q1, q2]);
		expect(mockedAxios.get).toHaveBeenCalledWith(base, expect.objectContaining({ headers: { Accept: "application/json" } }));
	});

	test("listQuestions rejects a body that is not the contract's shape", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: "<!doctype html>" });
		await expect(listQuestions(week3.id)).rejects.toBeTruthy();

		// An installed type's content is still its plugin's to check.
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [{ ...q1, content: { options: [q1.content.options[0]] } }] } });
		await expect(listQuestions(week3.id)).rejects.toBeTruthy();
	});

	test("listQuestions and getQuestion parse the envelope, so a question of a type this app does not have comes back as it is (ADR-015)", async () => {
		const hologram = { ...q2, type: "org.example.hologram", content: { beams: 3 } };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [q1, hologram] } });
		await expect(listQuestions(week3.id)).resolves.toEqual([q1, hologram]);

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: hologram } });
		await expect(getQuestion(week3.id, hologram.id)).resolves.toEqual(hologram);

		// The fields every question has are still checked.
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [{ ...hologram, type: "" }] } });
		await expect(listQuestions(week3.id)).rejects.toBeTruthy();
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [{ ...hologram, position: -1 }] } });
		await expect(listQuestions(week3.id)).rejects.toBeTruthy();
	});

	test("listQuestions and getQuestion keep a question whose content needs a newer plugin as it was stored, unparsed by the type's schema (ADR-016)", async () => {
		// Stored by a later version of the multiple-choice plugin, in a shape the one installed cannot read.
		const newer = { ...q2, content: { choices: [{ label: "Paris", weight: 2 }] }, needsNewerPlugin: true as const };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [q1, newer] } });
		await expect(listQuestions(week3.id)).resolves.toEqual([q1, newer]);

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: newer } });
		await expect(getQuestion(week3.id, newer.id)).resolves.toEqual(newer);

		// Without the flag, the same content is still the type's to refuse.
		const unflagged = { ...q2, content: newer.content };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [unflagged] } });
		await expect(listQuestions(week3.id)).rejects.toBeTruthy();
	});

	test("createQuestion POSTs the body as JSON; new options carry no id", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: q1 } });
		const body = {
			type: "io.github.m-messer.engageed.mcq" as const,
			prompt: "Capital of France?",
			content: { options: [{ text: "Paris", correct: true }, { text: "Lyon", correct: false }] },
		};

		await expect(createQuestion(week3.id, body)).resolves.toEqual(q1);
		expect(mockedAxios.post).toHaveBeenCalledWith(base, body, json);
		const sent = mockedAxios.post.mock.calls[0][1] as typeof body;
		for (const option of sent.content.options) {
			expect(option).not.toHaveProperty("id");
		}
	});

	test("getQuestion GETs one question", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: q2 } });

		await expect(getQuestion(week3.id, q2.id)).resolves.toEqual(q2);
		expect(mockedAxios.get).toHaveBeenCalledWith(`${base}/${q2.id}`, expect.anything());
	});

	test("updateQuestion PUTs the whole question; kept options keep their ids", async () => {
		const updated = { ...q1, prompt: "Changed" };
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { question: updated } });
		const body = {
			type: "io.github.m-messer.engageed.mcq" as const,
			prompt: "Changed",
			content: {
				options: [
					{ id: q1.content.options[0].id, text: "Right 1", correct: true },
					{ text: "Brand new", correct: false },
				],
			},
		};

		await expect(updateQuestion(week3.id, q1.id, body)).resolves.toEqual(updated);
		expect(mockedAxios.put).toHaveBeenCalledWith(`${base}/${q1.id}`, body, json);
		const sent = mockedAxios.put.mock.calls[0][1] as typeof body;
		expect(sent.content.options[0]).toHaveProperty("id", q1.content.options[0].id);
		expect(sent.content.options[1]).not.toHaveProperty("id");
	});

	test("deleteQuestion sends DELETE with a JSON content type and an empty JSON body", async () => {
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });

		await expect(deleteQuestion(week3.id, q1.id)).resolves.toBeUndefined();
		expect(mockedAxios.delete).toHaveBeenCalledWith(
			`${base}/${q1.id}`,
			expect.objectContaining({ data: {}, headers: expect.objectContaining({ "Content-Type": "application/json" }) }),
		);
	});

	test("reorderQuestions PUTs every id in the new order and returns the questions in that order", async () => {
		const reordered = [{ ...q2, position: 0 }, { ...q1, position: 1 }];
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { questions: reordered } });

		await expect(reorderQuestions(week3.id, [q2.id, q1.id])).resolves.toEqual(reordered);
		expect(mockedAxios.put).toHaveBeenCalledWith(`${base}/order`, { questionIds: [q2.id, q1.id] }, json);
	});

	test("failures reject with the server's status and message", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(404, { error: "Collection not found." }, base));
		const missing = await listQuestions(week3.id).catch((error: unknown) => error);
		expect(errorStatus(missing)).toBe(404);
		expect(errorMessage(missing)).toBe("Collection not found.");

		mockedAxios.post.mockRejectedValueOnce(httpError(409, { error: "A collection can have at most 200 questions." }, base));
		const full = await createQuestion(week3.id, { type: "io.github.m-messer.engageed.mcq", prompt: "x", content: { options: [] } }).catch((error: unknown) => error);
		expect(errorStatus(full)).toBe(409);
		expect(errorMessage(full)).toBe("A collection can have at most 200 questions.");

		mockedAxios.put.mockRejectedValueOnce(httpError(409, { error: "The questions have changed. Reload and try again." }, `${base}/order`));
		const changed = await reorderQuestions(week3.id, [uuid(1)]).catch((error: unknown) => error);
		expect(errorStatus(changed)).toBe(409);
		expect(errorMessage(changed)).toBe("The questions have changed. Reload and try again.");

		mockedAxios.delete.mockRejectedValueOnce(networkError(`${base}/${q1.id}`));
		const offline = await deleteQuestion(week3.id, q1.id).catch((error: unknown) => error);
		expect(errorStatus(offline)).toBeUndefined();
		expect(errorMessage(offline)).toBe("Cannot connect to server, please try again later.");
	});
});
