import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { registerQuestionType } from "../../../../src/question-types";
import { resetAuth, setUser } from "../../../../src/stores/auth";
import { setQuestionFlash } from "../../../../src/stores/questionFlash";
import {
	accessibleName,
	byId,
	click,
	description,
	mcqQuestion,
	type McqFixture,
	type MockedAxios,
	mountRoute,
	openDialog,
	router,
	settle,
	stubVisualViewport,
	week2,
	week3,
} from "../../../questions";
import { fakeWebPlugin } from "../../../fakePlugins";
import { deferred, httpError, instructor, networkError } from "../../../utils";

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

const PAGE = `/collections/${week3.id}`;
const LIST_URL = `/api/collections/${week3.id}/questions`;
const ORDER_URL = `${LIST_URL}/order`;

type Reply = unknown[] | (() => Promise<unknown>);

/** The questions GET for each collection id: a list, or a function returning the axios promise. */
let lists: Record<string, Reply>;

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		for (const collection of [week3, week2]) {
			if (url === `/api/collections/${collection.id}`) {
				return { status: 200, data: { collection } };
			}
			if (url === `/api/collections/${collection.id}/questions`) {
				const reply = lists[collection.id];
				if (typeof reply === "function") {
					return reply();
				}
				return { status: 200, data: { questions: reply ?? [] } };
			}
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

let wrapper: VueWrapper | undefined;

async function openPage(path = PAGE) {
	wrapper = await mountRoute(path);
	return wrapper;
}

function items(): HTMLLIElement[] {
	return [...document.querySelectorAll<HTMLLIElement>("#questions-list > li")];
}

function headings(): string[] {
	return items().map((li) => li.querySelector("h3")?.textContent?.trim() ?? "");
}

/** Each rendered prompt's text, without the line break that ends its Markdown paragraph. */
function prompts(): string[] {
	return items().map((li) => li.querySelector(".question-prompt")?.textContent?.trim() ?? "");
}

function statusText(): string {
	return byId("questions-status").textContent?.trim() ?? "";
}

function activeId(): string {
	return (document.activeElement as HTMLElement | null)?.id ?? "";
}

function button(id: string): HTMLButtonElement {
	return byId<HTMLButtonElement>(id);
}

function threeQuestions(): McqFixture[] {
	return [mcqQuestion(1), mcqQuestion(2), mcqQuestion(3)];
}

function renumbered(questions: McqFixture[]): McqFixture[] {
	return questions.map((q, position) => ({ ...q, position }));
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	lists = {};
	serve();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("question list: states", () => {
	test("announces loading while the questions are in flight", async () => {
		const pending = deferred();
		lists[week3.id] = () => pending.promise;
		await openPage();

		expect(byId("questions-status").getAttribute("role")).toBe("status");
		expect(statusText()).toContain("Loading the questions");

		pending.resolve({ status: 200, data: { questions: [mcqQuestion(1)] } });
		await settle();
		expect(statusText()).toBe("");
		expect(headings()).toEqual(["Question 1"]);
	});

	test("empty: says so, with a prominent add action that opens the editor for a registered type", async () => {
		lists[week3.id] = [];
		await openPage();

		expect(byId("questions-empty").textContent).toContain("This collection has no questions yet");
		const add = byId("add-question-btn");
		expect(add.closest("#questions-empty")).not.toBeNull();
		expect(add.textContent).toContain("Add a question");
		// With more than one question type it opens a menu of them, each linking to its editor.
		await click("add-question-btn");
		expect(byId("add-question-io.github.m-messer.engageed.mcq").getAttribute("href")).toBe(`/collections/${week3.id}/questions/new?type=io.github.m-messer.engageed.mcq`);
		expect(document.getElementById("questions-list")).toBeNull();
	});

	test("a failed load shows the message, and Try again reloads", async () => {
		lists[week3.id] = async () => { throw networkError(LIST_URL); };
		await openPage();

		expect(byId("questions-load-error").querySelector("[role=alert]")?.textContent).toContain("Cannot connect to server");
		expect(document.getElementById("questions-list")).toBeNull();

		lists[week3.id] = [mcqQuestion(1)];
		await click("questions-retry");
		expect(headings()).toEqual(["Question 1"]);
		expect(document.getElementById("questions-load-error")).toBeNull();
	});

	test("shows the server's message when it sends one", async () => {
		lists[week3.id] = async () => { throw httpError(404, { error: "Collection not found." }, LIST_URL); };
		await openPage();
		expect(byId("questions-load-error").textContent).toContain("Collection not found.");
	});

	test("populated: an ordered list of numbered questions with prompts and options, under one h1 and the Questions h2", async () => {
		lists[week3.id] = threeQuestions();
		await openPage();

		const list = byId("questions-list");
		expect(list.tagName).toBe("OL");
		expect(headings()).toEqual(["Question 1", "Question 2", "Question 3"]);
		expect(document.querySelectorAll("h1")).toHaveLength(1);
		expect(byId("questions-heading").tagName).toBe("H2");
		expect(items()[0].querySelectorAll("h3")).toHaveLength(1);
		expect(prompts()).toEqual(["Question text 1", "Question text 2", "Question text 3"]);
		const options = items()[0].querySelector("ul");
		expect(options?.querySelectorAll("li")).toHaveLength(2);
		expect(items()[0].textContent).toContain("Multiple choice");
		// The add action moves to the heading row once there are questions.
		expect(byId("add-question-btn").closest("#questions-empty")).toBeNull();
	});

	test("correct options are identified in text, not by colour alone", async () => {
		lists[week3.id] = [mcqQuestion(1)];
		await openPage();

		const [right, wrong] = [...items()[0].querySelectorAll("ul > li")];
		expect(right.textContent).toContain("Correct");
		expect(right.textContent).toContain("Right 1");
		expect(wrong.textContent).not.toContain("Correct");
		// The icons are decorative; the text carries the meaning.
		for (const icon of items()[0].querySelectorAll("ul .v-icon")) {
			expect(icon.getAttribute("aria-hidden")).toBe("true");
		}
	});

	test("a question with no correct option says it works as a poll", async () => {
		const poll = mcqQuestion(1, {
			content: { options: [{ id: mcqQuestion(9).content.options[0].id, text: "Yes", correct: false }, { id: mcqQuestion(9).content.options[1].id, text: "No", correct: false }] },
		});
		lists[week3.id] = [poll];
		await openPage();

		expect(items()[0].textContent).not.toContain("Correct:");
		expect(items()[0].textContent).toContain("poll");
	});

	test("line breaks in a long prompt reach the page in full", async () => {
		const prompt = `First line\nSecond line ${"x".repeat(1980)}`;
		lists[week3.id] = [mcqQuestion(1, { prompt })];
		await openPage();

		const element = items()[0].querySelector<HTMLElement>(".question-prompt");
		// The prompt is Markdown: its single line break renders as a <br>, and the text comes through whole.
		expect(element?.querySelector("p > br")).not.toBeNull();
		expect(element?.textContent?.trim()).toBe(prompt);
	});

	test("the in-use note says ending the session unlocks it too", async () => {
		const inUse = mcqQuestion(2, { inUse: true });
		lists[week3.id] = [mcqQuestion(1), inUse];
		await openPage();

		expect(byId(`question-locked-${inUse.id}`).textContent).toMatch(/\bend (the|this) session\b/i);
	});

	test("a question in use in a live session has Edit and Delete disabled saying why; it can still be moved", async () => {
		const answered = mcqQuestion(2, { inUse: true });
		lists[week3.id] = [mcqQuestion(1), answered, mcqQuestion(3)];
		await openPage();

		const edit = button(`edit-question-${answered.id}`);
		const remove = button(`delete-question-${answered.id}`);
		for (const action of [edit, remove]) {
			expect(action.tagName).toBe("BUTTON");
			expect(action.disabled).toBe(true);
			expect(description(action)).toMatch(/live session/);
		}
		expect(items()[1].textContent).toContain("live session");
		expect(button(`move-up-${answered.id}`).disabled).toBe(false);
		expect(button(`move-down-${answered.id}`).disabled).toBe(false);

		// The others are unaffected; Edit is a link to the editor.
		const editFirst = byId(`edit-question-${mcqQuestion(1).id}`);
		expect(editFirst.getAttribute("href")).toBe(`/collections/${week3.id}/questions/${mcqQuestion(1).id}`);
	});

	test("every action has an accessible name with the question's number", async () => {
		lists[week3.id] = threeQuestions();
		await openPage();

		const q2 = mcqQuestion(2);
		expect(accessibleName(byId(`move-up-${q2.id}`))).toBe("Move question 2 up");
		expect(accessibleName(byId(`move-down-${q2.id}`))).toBe("Move question 2 down");
		expect(accessibleName(byId(`edit-question-${q2.id}`))).toBe("Edit question 2");
		expect(accessibleName(byId(`delete-question-${q2.id}`))).toBe("Delete question 2");
	});

	test("a notice left by the editor is announced and focus goes to the question", async () => {
		const q2 = mcqQuestion(2);
		lists[week3.id] = threeQuestions();
		setQuestionFlash({ collectionId: week3.id, message: "Question 2 saved.", focus: { kind: "question", questionId: q2.id } });
		await openPage();

		expect(statusText()).toContain("Question 2 saved.");
		expect(activeId()).toBe(`question-heading-${q2.id}`);
	});

	test("a notice for another collection is discarded", async () => {
		lists[week3.id] = threeQuestions();
		setQuestionFlash({ collectionId: week2.id, message: "Question 2 saved." });
		await openPage();
		expect(statusText()).not.toContain("saved");
	});
});

describe("question list: delete", () => {
	async function openDelete(question: McqFixture) {
		await click(`delete-question-${question.id}`);
		const dialog = openDialog("delete-question-heading");
		expect(dialog).not.toBeNull();
		return dialog!;
	}

	test("asks first, naming the question; confirming deletes it and renumbers the rest", async () => {
		const [q1, q2, q3] = threeQuestions();
		lists[week3.id] = [q1, q2, q3];
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });
		await openPage();

		const dialog = await openDelete(q2);
		expect(byId("delete-question-heading").textContent).toContain("Delete question 2");
		expect(byId("delete-question-heading").textContent).toContain("Question text 2");
		expect(dialog.getAttribute("aria-modal")).toBe("true");
		expect(activeId()).toBe("delete-question-cancel");
		expect(mockedAxios.delete).not.toHaveBeenCalled();

		await click("delete-question-confirm");
		expect(mockedAxios.delete).toHaveBeenCalledWith(`${LIST_URL}/${q2.id}`, expect.objectContaining({ data: {} }));
		expect(headings()).toEqual(["Question 1", "Question 2"]);
		expect(prompts()).toEqual(["Question text 1", "Question text 3"]);
		expect(statusText()).toContain("Deleted question 2.");
		// Focus goes to the question that took its place.
		expect(activeId()).toBe(`question-heading-${q3.id}`);
	});

	test("the confirmation names a long prompt by its start", async () => {
		const long = mcqQuestion(1, { prompt: `Which of these statements about photosynthesis\nis true ${"y".repeat(500)}` });
		lists[week3.id] = [long];
		await openPage();

		await openDelete(long);
		const heading = byId("delete-question-heading").textContent ?? "";
		expect(heading).toContain("Which of these statements about photosynthesis is true");
		expect(heading).toContain("…");
		expect(heading.length).toBeLessThan(120);
	});

	test("cancel keeps the question and returns focus to its Delete button", async () => {
		const [q1] = threeQuestions();
		lists[week3.id] = [q1];
		await openPage();

		byId(`delete-question-${q1.id}`).focus();
		await openDelete(q1);
		await click("delete-question-cancel");

		expect(mockedAxios.delete).not.toHaveBeenCalled();
		expect(openDialog("delete-question-heading")).toBeNull();
		expect(headings()).toEqual(["Question 1"]);
		expect(activeId()).toBe(`delete-question-${q1.id}`);
	});

	test("409 keeps the question and shows the server's message", async () => {
		const [q1, q2] = threeQuestions();
		lists[week3.id] = [q1, q2];
		const message = "This question is open in a session and cannot be deleted.";
		mockedAxios.delete.mockRejectedValueOnce(httpError(409, { error: message }, `${LIST_URL}/${q1.id}`));
		await openPage();

		await openDelete(q1);
		await click("delete-question-confirm");

		expect(headings()).toEqual(["Question 1", "Question 2"]);
		expect(byId("questions-action-error").textContent).toContain(message);
		expect(byId("questions-action-error").getAttribute("role")).toBe("alert");
	});

	test("409 because it was opened in a session meanwhile reloads the list, which then shows it locked", async () => {
		const [q1, q2] = threeQuestions();
		lists[week3.id] = [q1, q2];
		const message = "This question is open in a session and cannot be deleted.";
		mockedAxios.delete.mockRejectedValueOnce(httpError(409, { error: message }, `${LIST_URL}/${q1.id}`));
		await openPage();
		expect(document.getElementById(`question-locked-${q1.id}`)).toBeNull();

		// Meanwhile it was opened in a live session.
		lists[week3.id] = [{ ...q1, inUse: true }, q2];
		await openDelete(q1);
		await click("delete-question-confirm");

		expect(byId("questions-action-error").textContent).toContain(message);
		expect(document.getElementById(`question-locked-${q1.id}`)).not.toBeNull();
		expect(byId(`delete-question-${q1.id}`)?.hasAttribute("disabled")).toBe(true);
		expect(activeId()).toBe(`question-heading-${q1.id}`);
	});

	test("404 removes the question and says it no longer exists", async () => {
		const [q1, q2] = threeQuestions();
		lists[week3.id] = [q1, q2];
		mockedAxios.delete.mockRejectedValueOnce(httpError(404, { error: "Question not found." }, `${LIST_URL}/${q2.id}`));
		await openPage();

		await openDelete(q2);
		await click("delete-question-confirm");

		expect(headings()).toEqual(["Question 1"]);
		expect(statusText()).toMatch(/Question 2 no longer exists/);
		// It was the last one: focus goes to the one before.
		expect(activeId()).toBe(`question-heading-${q1.id}`);
	});

	test("deleting the only question leaves the empty state with focus on Add", async () => {
		const q1 = mcqQuestion(1);
		lists[week3.id] = [q1];
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });
		await openPage();

		await openDelete(q1);
		await click("delete-question-confirm");

		expect(byId("questions-empty")).toBeTruthy();
		expect(activeId()).toBe("add-question-btn");
	});

	test("deleting the only question disables Start session and explains why", async () => {
		const q1 = mcqQuestion(1);
		lists[week3.id] = [q1];
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });
		await openPage();
		expect(button("start-session").disabled).toBe(false);
		expect(button("start-session").getAttribute("aria-describedby")).toBeNull();

		await openDelete(q1);
		await click("delete-question-confirm");

		expect(button("start-session").disabled).toBe(true);
		expect(description(button("start-session"))).toContain("Add a question before starting a session.");
	});
});

describe("collection page: start session", () => {
	test("is disabled while the questions load, and enabled once there are some", async () => {
		const pending = deferred();
		lists[week3.id] = () => pending.promise;
		await openPage();
		expect(button("start-session").disabled).toBe(true);

		pending.resolve({ status: 200, data: { questions: [mcqQuestion(1)] } });
		await settle();
		expect(button("start-session").disabled).toBe(false);
	});

	test("is disabled when the questions could not be loaded", async () => {
		lists[week3.id] = () => Promise.reject(networkError());
		await openPage();

		expect(button("start-session").disabled).toBe(true);
	});

	test("shows it is starting and cannot be pressed twice", async () => {
		lists[week3.id] = [mcqQuestion(1)];
		const pending = deferred();
		mockedAxios.post.mockImplementationOnce(() => pending.promise);
		await openPage();

		await click("start-session");
		await click("start-session");

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect(button("start-session").disabled).toBe(true);
	});
});

describe("question list: reorder", () => {
	function ids(questions: McqFixture[]): string[] {
		return questions.map((q) => q.id);
	}

	test("the first question's Move up and the last's Move down are disabled", async () => {
		const [q1, q2, q3] = threeQuestions();
		lists[week3.id] = [q1, q2, q3];
		await openPage();

		expect(button(`move-up-${q1.id}`).disabled).toBe(true);
		expect(button(`move-down-${q1.id}`).disabled).toBe(false);
		expect(button(`move-up-${q3.id}`).disabled).toBe(false);
		expect(button(`move-down-${q3.id}`).disabled).toBe(true);
	});

	test("Move down sends the full new order, renumbers at once, announces it and keeps focus on the button", async () => {
		const [q1, q2, q3] = threeQuestions();
		lists[week3.id] = [q1, q2, q3];
		const pending = deferred();
		mockedAxios.put.mockReturnValueOnce(pending.promise);
		await openPage();

		byId(`move-down-${q1.id}`).focus();
		await click(`move-down-${q1.id}`);

		expect(mockedAxios.put).toHaveBeenCalledWith(ORDER_URL, { questionIds: ids([q2, q1, q3]) }, expect.anything());
		// Optimistic: the new order and numbers show before the server answers.
		expect(prompts()).toEqual(["Question text 2", "Question text 1", "Question text 3"]);
		expect(headings()).toEqual(["Question 1", "Question 2", "Question 3"]);
		expect(statusText()).toContain("Question moved to position 2 of 3.");
		expect(activeId()).toBe(`move-down-${q1.id}`);
		expect(accessibleName(byId(`move-down-${q1.id}`))).toBe("Move question 2 down");

		pending.resolve({ status: 200, data: { questions: renumbered([q2, q1, q3]) } });
		await settle();
		expect(prompts()).toEqual(["Question text 2", "Question text 1", "Question text 3"]);
	});

	test("Move up to the top moves focus to Move down, since Move up is now disabled", async () => {
		const [q1, q2, q3] = threeQuestions();
		lists[week3.id] = [q1, q2, q3];
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { questions: renumbered([q2, q1, q3]) } });
		await openPage();

		byId(`move-up-${q2.id}`).focus();
		await click(`move-up-${q2.id}`);

		expect(mockedAxios.put).toHaveBeenCalledWith(ORDER_URL, { questionIds: ids([q2, q1, q3]) }, expect.anything());
		expect(button(`move-up-${q2.id}`).disabled).toBe(true);
		expect(activeId()).toBe(`move-down-${q2.id}`);
		expect(statusText()).toContain("Question moved to position 1 of 3.");
	});

	test("a failed move restores the previous order and shows the message", async () => {
		const [q1, q2, q3] = threeQuestions();
		lists[week3.id] = [q1, q2, q3];
		mockedAxios.put.mockRejectedValueOnce(networkError(ORDER_URL));
		await openPage();

		byId(`move-down-${q2.id}`).focus();
		await click(`move-down-${q2.id}`);

		expect(prompts()).toEqual(["Question text 1", "Question text 2", "Question text 3"]);
		expect(byId("questions-action-error").textContent).toContain("Cannot connect to server");
		expect(statusText()).not.toContain("moved");
		expect(document.activeElement).not.toBe(document.body);
	});

	test("409 \"have changed\" reloads the list and shows the message", async () => {
		const [q1, q2, q3] = threeQuestions();
		lists[week3.id] = [q1, q2, q3];
		const message = "The questions have changed. Reload and try again.";
		mockedAxios.put.mockRejectedValueOnce(httpError(409, { error: message }, ORDER_URL));
		await openPage();
		const listGets = () => mockedAxios.get.mock.calls.filter(([url]) => url === LIST_URL).length;
		expect(listGets()).toBe(1);

		// Meanwhile someone else added a fourth question.
		const q4 = mcqQuestion(4);
		lists[week3.id] = [q1, q2, q3, q4];
		await click(`move-down-${q1.id}`);

		expect(listGets()).toBe(2);
		expect(prompts()).toEqual(["Question text 1", "Question text 2", "Question text 3", "Question text 4"]);
		expect(byId("questions-action-error").textContent).toContain(message);
	});

	test("two quick moves are sent one after the other, the second with both moves applied", async () => {
		const [q1, q2, q3] = threeQuestions();
		lists[week3.id] = [q1, q2, q3];
		const first = deferred();
		const second = deferred();
		mockedAxios.put.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		await openPage();

		byId(`move-down-${q1.id}`).click();
		byId(`move-down-${q1.id}`).click();
		await settle();

		expect(prompts()).toEqual(["Question text 2", "Question text 3", "Question text 1"]);
		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		expect(mockedAxios.put.mock.calls[0][1]).toEqual({ questionIds: ids([q2, q1, q3]) });

		first.resolve({ status: 200, data: { questions: renumbered([q2, q1, q3]) } });
		await settle();
		// The first answer does not undo the second move, which is still waiting.
		expect(prompts()).toEqual(["Question text 2", "Question text 3", "Question text 1"]);
		expect(mockedAxios.put).toHaveBeenCalledTimes(2);
		expect(mockedAxios.put.mock.calls[1][1]).toEqual({ questionIds: ids([q2, q3, q1]) });

		second.resolve({ status: 200, data: { questions: renumbered([q2, q3, q1]) } });
		await settle();
		expect(prompts()).toEqual(["Question text 2", "Question text 3", "Question text 1"]);
		expect(button(`move-down-${q1.id}`).disabled).toBe(true);
	});

	test("when the first of two queued moves fails, the second is not sent and the server's order returns", async () => {
		const [q1, q2, q3] = threeQuestions();
		lists[week3.id] = [q1, q2, q3];
		const first = deferred();
		mockedAxios.put.mockReturnValueOnce(first.promise.then(() => { throw networkError(ORDER_URL); }));
		await openPage();

		byId(`move-down-${q1.id}`).click();
		byId(`move-down-${q1.id}`).click();
		await settle();
		first.resolve(undefined);
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		expect(prompts()).toEqual(["Question text 1", "Question text 2", "Question text 3"]);
		expect(byId("questions-action-error").textContent).toContain("Cannot connect to server");
	});
});

describe("question list: stale responses", () => {
	test("going from A to B, A's slow questions never appear under B's URL", async () => {
		const a = deferred();
		lists[week3.id] = () => a.promise;
		lists[week2.id] = [mcqQuestion(1, { collectionId: week2.id, prompt: "From week 2" })];
		await openPage(PAGE);

		await router.push(`/collections/${week2.id}`);
		await settle();
		expect(prompts()).toEqual(["From week 2"]);

		a.resolve({ status: 200, data: { questions: [mcqQuestion(1, { prompt: "From week 3" })] } });
		await settle();
		expect(router.currentRoute.value.path).toBe(`/collections/${week2.id}`);
		expect(prompts()).toEqual(["From week 2"]);
	});

	test("a stale failure for A does not replace B's list with an error", async () => {
		const a = deferred();
		lists[week3.id] = () => a.promise.then(() => { throw networkError(LIST_URL); });
		lists[week2.id] = [];
		await openPage(PAGE);
		await router.push(`/collections/${week2.id}`);
		await settle();

		a.resolve(undefined);
		await settle();
		expect(document.getElementById("questions-load-error")).toBeNull();
		expect(byId("questions-empty")).toBeTruthy();
	});
});

describe("question list: a question of a type that isn't installed (B5, ADR-015)", () => {
	const hologram = { ...mcqQuestion(2), type: "org.example.hologram", prompt: "Look at the hologram.", content: { beams: 3 } };

	test("shows it under \"Unknown question type\", says the type isn't installed, and disables its edit link", async () => {
		lists[week3.id] = [mcqQuestion(1), hologram];
		await openPage();

		expect(headings()).toEqual(["Question 1", "Question 2"]);
		const item = items()[1];
		expect(item.textContent).toContain("Unknown question type");
		expect(item.textContent).toMatch(/This question type isn[’']t installed\./);
		expect(prompts()[1]).toBe("Look at the hologram.");
		const edit = button(`edit-question-${hologram.id}`);
		expect(edit.hasAttribute("href")).toBe(false);
		expect(edit.disabled || edit.getAttribute("aria-disabled") === "true").toBe(true);
		// The installed type's question beside it is untouched.
		expect(items()[0].textContent).not.toMatch(/isn[’']t installed/);
		expect(button(`edit-question-${mcqQuestion(1).id}`).getAttribute("href")).toBe(`/collections/${week3.id}/questions/${mcqQuestion(1).id}`);
	});
});

describe("question list: messages about a question's type (F7)", () => {
	const hologram = { ...mcqQuestion(2), type: "org.example.hologram", prompt: "Look at the hologram.", content: { beams: 3 } };

	test("the disabled Edit button of a question whose type isn't installed is described by that note", async () => {
		lists[week3.id] = [mcqQuestion(1), hologram];
		await openPage();

		expect(description(button(`edit-question-${hologram.id}`))).toMatch(/This question type isn[’']t installed\./);
		expect(description(button(`edit-question-${mcqQuestion(1).id}`))).toBe("");
	});

	test("a question that is on screen and of a type that isn't installed has both notes in its Edit button's description", async () => {
		lists[week3.id] = [{ ...hologram, inUse: true }];
		await openPage();

		const described = description(button(`edit-question-${hologram.id}`));
		expect(described).toMatch(/This question type isn[’']t installed\./);
		expect(described).toMatch(/on screen in a live session/);
	});

	test("a type whose components fail to load says so in an alert", async () => {
		const brokenType = "org.example.broken-list";
		const removeBroken = registerQuestionType(fakeWebPlugin(brokenType, {
			loadInstructorComponents: async () => {
				throw new Error("Failed to fetch dynamically imported module");
			},
		}, "Broken"));
		try {
			// The fake type is the SDK's short answer type, whose content is its accepted answers.
			lists[week3.id] = [{ ...mcqQuestion(1), type: brokenType, content: { answers: ["42"] } }, { ...mcqQuestion(2), type: brokenType, content: { answers: ["7"] } }];
			await openPage();
			await settle();

			const alerts = [...document.querySelectorAll("[role=alert]")].map((element) => element.textContent?.trim() ?? "");
			expect(alerts.filter((text) => /could not be loaded\. Reload the page to try again\./.test(text)), "announced once for the list, not once per question").toHaveLength(1);
		} finally {
			removeBroken();
		}
	});
});
