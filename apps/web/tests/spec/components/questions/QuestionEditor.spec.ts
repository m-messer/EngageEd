import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetAuth, setUser } from "../../../../src/stores/auth";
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
	type,
	week3,
} from "../../../questions";
import { deferred, httpError, instructor, networkError } from "../../../utils";

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

const COLLECTION_PAGE = `/collections/${week3.id}`;
const NEW_PAGE = `${COLLECTION_PAGE}/questions/new?type=io.github.m-messer.engageed.mcq`;
const LIST_URL = `/api/collections/${week3.id}/questions`;

/** What the fake server holds: the collection's questions, also served one by one. */
let stored: McqFixture[];

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		if (url === LIST_URL) {
			return { status: 200, data: { questions: stored } };
		}
		const one = stored.find((q) => url === `${LIST_URL}/${q.id}`);
		if (one) {
			return { status: 200, data: { question: one } };
		}
		if (url.startsWith(`${LIST_URL}/`)) {
			throw httpError(404, { error: "Question not found." }, url);
		}
		throw httpError(404, { error: "Collection not found." }, url);
	});
}

let wrapper: VueWrapper | undefined;

async function openEditor(path = NEW_PAGE) {
	wrapper = await mountRoute(path);
	// The type's editor is loaded on demand; its first load in a worker takes a moment.
	await vi.waitFor(() => {
		if (document.getElementById("question-editor-form") && !document.querySelector(".mcq-options")) {
			throw new Error("the multiple-choice editor has not loaded yet");
		}
	}, { timeout: 5000 });
	await settle();
	return wrapper;
}

function promptField(): HTMLTextAreaElement {
	return byId<HTMLTextAreaElement>("question-prompt");
}

function optionFields(): HTMLTextAreaElement[] {
	return [...document.querySelectorAll<HTMLTextAreaElement>(".option-row textarea:not(.v-textarea__sizer)")];
}

function correctBoxes(): HTMLInputElement[] {
	return [...document.querySelectorAll<HTMLInputElement>(".option-row input[type=checkbox]")];
}

function removeButtons(): HTMLButtonElement[] {
	return [...document.querySelectorAll<HTMLButtonElement>(".option-row button")].filter((b) => /^Remove option/.test(accessibleName(b)));
}

function addOptionButton(): HTMLButtonElement {
	return byId<HTMLButtonElement>("question-add-option");
}

function activeElement(): HTMLElement | null {
	return document.activeElement as HTMLElement | null;
}

/** The error text Vuetify shows under a field (in its messages element, which the field is described by; the counter sits beside it). */
function fieldError(field: HTMLElement): string {
	return document.getElementById(`${field.id}-messages`)?.querySelector(".v-messages__message")?.textContent?.trim() ?? "";
}

async function fill(prompt: string, options: string[]) {
	await type(promptField(), prompt);
	while (optionFields().length < options.length) {
		await click(addOptionButton());
	}
	for (const [index, text] of options.entries()) {
		await type(optionFields()[index], text);
	}
}

/** Waits for the navigation back to the collection page, which is lazy-loaded (slow on its first load in a worker). */
async function reachedCollectionPage() {
	await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(COLLECTION_PAGE), { timeout: 5000 });
	await settle();
}

async function save() {
	await click("question-save");
	await settle();
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	stored = [];
	serve();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("question editor: new multiple-choice question", () => {
	test("shows a labelled prompt, two labelled option rows in a group, and the poll hint", async () => {
		await openEditor();

		expect(document.querySelectorAll("h1")).toHaveLength(1);
		expect(byId("question-editor-title").textContent).toContain("New multiple-choice question");
		expect(document.title).toBe("New multiple-choice question – EngageEd");
		expect(accessibleName(promptField())).toContain("Question");
		expect(optionFields().map(accessibleName)).toEqual(["Option 1", "Option 2"]);
		expect(correctBoxes().map(accessibleName)).toEqual(["Option 1 is correct", "Option 2 is correct"]);
		expect(correctBoxes().every((box) => !box.checked)).toBe(true);
		expect(removeButtons().map(accessibleName)).toEqual(["Remove option 1", "Remove option 2"]);

		const fieldset = optionFields()[0].closest("fieldset");
		expect(fieldset?.querySelector("legend")?.textContent).toContain("Options");
		expect(description(fieldset!)).toMatch(/No option has to be correct/);
		expect(byId("editor-back").getAttribute("href")).toBe(COLLECTION_PAGE);
		expect(byId("editor-back").textContent).toContain("Back to Week 3 quiz");
	});

	test("create sends exactly { type, prompt, explanation, revealOnClose, content: { allowMultiple, options: [{ text, correct }] } } and returns to the list", async () => {
		const created = mcqQuestion(1, { prompt: "Capital of France?" });
		mockedAxios.post.mockImplementationOnce(async () => {
			stored = [created];
			return { status: 201, data: { question: created } };
		});
		await openEditor();

		await fill("  Capital of France?  ", ["Paris", "Lyon"]);
		await click(correctBoxes()[0]);
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		const [url, body, options] = mockedAxios.post.mock.calls[0];
		expect(url).toBe(LIST_URL);
		expect(body).toStrictEqual({
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Capital of France?",
			explanation: "",
			revealOnClose: false,
			content: { allowMultiple: false, options: [{ text: "Paris", correct: true }, { text: "Lyon", correct: false }] },
		});
		expect(options).toEqual(expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) }));

		// The collection page is lazy-loaded; this may be its first load in the worker.
		await reachedCollectionPage();
		await vi.waitFor(() => expect(document.getElementById("questions-status")?.textContent).toContain("Question 1 added."));
		expect(activeElement()?.id).toBe(`question-heading-${created.id}`);
	});

	test("a question with no correct option can be saved (a poll)", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1) } });
		await openEditor();

		await fill("Coffee or tea?", ["Coffee", "Tea"]);
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		const body = mockedAxios.post.mock.calls[0][1] as { content: { options: { correct: boolean }[] } };
		expect(body.content.options.every((o) => o.correct === false)).toBe(true);
	});

	test("line breaks in the prompt and options are sent", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1) } });
		await openEditor();

		await fill("Line one\r\nLine two", ["A\nB", "C"]);
		await save();

		const body = mockedAxios.post.mock.calls[0][1] as { prompt: string, content: { options: { text: string }[] } };
		expect(body.prompt).toBe("Line one\nLine two");
		expect(body.content.options[0].text).toBe("A\nB");
	});
});

describe("question editor: validation", () => {
	test("an empty prompt is refused without calling the API, on the field, with focus moved to it", async () => {
		await openEditor();
		await fill("", ["Paris", "Lyon"]);
		optionFields()[1].focus();
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(activeElement()).toBe(promptField());
		expect(fieldError(promptField())).toBe("You must enter the question.");
		expect(promptField().getAttribute("aria-describedby")).toContain(`${promptField().id}-messages`);
		expect(document.getElementById(`${promptField().id}-messages`)?.getAttribute("role")).toBe("alert");
	});

	test("an empty option is refused, with focus on that option", async () => {
		await openEditor();
		await fill("Capital of France?", ["Paris", "   "]);
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(activeElement()).toBe(optionFields()[1]);
		expect(fieldError(optionFields()[1])).toBe("You must enter the option's text.");
	});

	test("focus goes to the first invalid field in page order", async () => {
		await openEditor();
		await fill("", ["", "Lyon"]);
		await save();
		expect(activeElement()).toBe(promptField());

		await type(promptField(), "Fixed");
		await save();
		expect(activeElement()).toBe(optionFields()[0]);
		expect(mockedAxios.post).not.toHaveBeenCalled();
	});

	test("over-length prompt and option text are refused with the shared messages", async () => {
		await openEditor();
		await fill("q".repeat(2001), ["o".repeat(501), "Fine"]);
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(fieldError(promptField())).toBe("The question must be at most 2000 characters long.");
		expect(fieldError(optionFields()[0])).toBe("An option must be at most 500 characters long.");

		// Exactly at the limits is fine.
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1) } });
		await type(promptField(), "q".repeat(2000));
		await type(optionFields()[0], "o".repeat(500));
		await save();
		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
	});

	test("fewer than two options cannot be reached: Remove is disabled at two and says why", async () => {
		await openEditor();

		for (const remove of removeButtons()) {
			expect(remove.disabled).toBe(true);
			expect(description(remove)).toMatch(/minimum/);
		}
		removeButtons()[0].click();
		await settle();
		expect(optionFields()).toHaveLength(2);
	});
});

describe("question editor: options", () => {
	test("Add option focuses the new field; at ten options it is disabled and says why", async () => {
		await openEditor();

		for (let count = 3; count <= 10; count++) {
			await click(addOptionButton());
			expect(optionFields()).toHaveLength(count);
			expect(activeElement()).toBe(optionFields()[count - 1]);
			expect(accessibleName(optionFields()[count - 1])).toBe(`Option ${count}`);
		}
		expect(addOptionButton().disabled).toBe(true);
		expect(description(addOptionButton())).toMatch(/maximum/);
		expect(removeButtons().every((b) => !b.disabled)).toBe(true);

		addOptionButton().click();
		await settle();
		expect(optionFields()).toHaveLength(10);
	});

	test("removing an option focuses the one that took its place, or the new last one, and announces it", async () => {
		await openEditor();
		await fill("Q", ["A", "B", "C", "D"]);

		await click(removeButtons()[1]);
		expect(optionFields().map((f) => f.value)).toEqual(["A", "C", "D"]);
		expect(activeElement()).toBe(optionFields()[1]);
		expect(byId("question-options-status").textContent).toContain("Option 2 removed.");

		await click(removeButtons()[2]);
		expect(optionFields().map((f) => f.value)).toEqual(["A", "C"]);
		expect(activeElement()).toBe(optionFields()[1]);
		expect(optionFields().map(accessibleName)).toEqual(["Option 1", "Option 2"]);
	});
});

describe("question editor: editing", () => {
	const q2 = mcqQuestion(2, { prompt: "Pick the primes" });
	const editPage = `${COLLECTION_PAGE}/questions/${q2.id}`;

	test("pre-fills from the stored question", async () => {
		stored = [mcqQuestion(1), q2];
		await openEditor(editPage);

		expect(byId("question-editor-title").textContent).toContain("Edit question 2");
		expect(promptField().value).toBe("Pick the primes");
		expect(optionFields().map((f) => f.value)).toEqual(["Right 2", "Wrong 2"]);
		expect(correctBoxes().map((b) => b.checked)).toEqual([true, false]);
		expect(byId("question-save").textContent).toContain("Save changes");
	});

	test("sends kept options with their ids and added options without, by PUT", async () => {
		stored = [q2];
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { question: { ...q2, prompt: "Pick the primes!" } } });
		await openEditor(editPage);

		await type(promptField(), "Pick the primes!");
		await type(optionFields()[1], "Still wrong");
		await click(addOptionButton());
		await type(optionFields()[2], "New one");
		await click(correctBoxes()[2]);
		await save();

		expect(mockedAxios.put).toHaveBeenCalledWith(
			`${LIST_URL}/${q2.id}`,
			{
				type: "io.github.m-messer.engageed.mcq",
				prompt: "Pick the primes!",
				explanation: "",
				revealOnClose: false,
				content: {
					allowMultiple: false,
					options: [
						{ id: q2.content.options[0].id, text: "Right 2", correct: true },
						{ id: q2.content.options[1].id, text: "Still wrong", correct: false },
						{ text: "New one", correct: true },
					],
				},
			},
			expect.anything(),
		);
		const sent = mockedAxios.put.mock.calls[0][1] as { content: { options: object[] } };
		expect(sent.content.options[2]).not.toHaveProperty("id");
		await settle();
		await reachedCollectionPage();
	});

	test("a removed stored option is left out of the PUT", async () => {
		const three = mcqQuestion(2, {
			content: { options: [...q2.content.options, { id: mcqQuestion(7).content.options[0].id, text: "Third", correct: false }] },
		});
		stored = [three];
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { question: three } });
		await openEditor(editPage);

		await click(removeButtons()[0]);
		await save();

		const sent = mockedAxios.put.mock.calls[0][1] as { content: { options: { id?: string }[] } };
		expect(sent.content.options.map((o) => o.id)).toEqual([q2.content.options[1].id, mcqQuestion(7).content.options[0].id]);
	});

	test("a question in use in a live session cannot be edited and says why", async () => {
		stored = [{ ...q2, inUse: true }];
		await openEditor(editPage);

		expect(document.getElementById("question-editor-form")).toBeNull();
		expect(byId("question-editor-locked").textContent).toMatch(/live session/);
	});

	test("the in-use note says ending the session unlocks it too", async () => {
		stored = [{ ...q2, inUse: true }];
		await openEditor(editPage);

		expect(byId("question-editor-locked").textContent).toMatch(/\bend (the|this) session\b/i);
	});

	test("a question that does not exist shows the server's message with a way back", async () => {
		stored = [];
		await openEditor(editPage);

		expect(byId("question-editor-title").textContent).toContain("Question not found.");
		expect(document.title).toBe("Question not found – EngageEd");
		expect(byId("question-editor-not-found").querySelector("a")?.getAttribute("href")).toBe(COLLECTION_PAGE);
	});
});

describe("question editor: server errors keep the draft", () => {
	test.each([
		["400", () => httpError(400, { error: "The question must be at most 2000 characters long." }, LIST_URL), "The question must be at most 2000 characters long."],
		["409", () => httpError(409, { error: "A collection can have at most 200 questions." }, LIST_URL), "A collection can have at most 200 questions."],
		["network", () => networkError(LIST_URL), "Cannot connect to server, please try again later."],
	])("%s on create", async (_label, failure, message) => {
		mockedAxios.post.mockRejectedValueOnce(failure());
		await openEditor();
		await fill("Capital of France?", ["Paris", "Lyon"]);
		await click(correctBoxes()[0]);
		await save();

		expect(byId("question-server-error").textContent).toContain(message);
		expect(byId("question-server-error").getAttribute("role")).toBe("alert");
		expect(router.currentRoute.value.fullPath).toBe(NEW_PAGE);
		expect(promptField().value).toBe("Capital of France?");
		expect(optionFields().map((f) => f.value)).toEqual(["Paris", "Lyon"]);
		expect(correctBoxes()[0].checked).toBe(true);
	});

	test("the server's message takes focus, so it is read out and found at once", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: "The question must be at most 2000 characters long." }, LIST_URL));
		await openEditor();
		await fill("Capital of France?", ["Paris", "Lyon"]);
		await save();

		expect(document.activeElement?.id).toBe("question-server-error");
	});

	test("a 503 shows the server's message for a type that has no message of its own for it", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(503, { error: "Service temporarily unavailable. Try again shortly." }, LIST_URL));
		await openEditor();
		await fill("Capital of France?", ["Paris", "Lyon"]);
		await save();

		expect(byId("question-server-error").textContent).toContain("Service temporarily unavailable. Try again shortly.");
		expect(promptField().value).toBe("Capital of France?");
	});

	test("409 on edit (it was opened in a session meanwhile) is shown and the edits stay", async () => {
		const q1 = mcqQuestion(1);
		stored = [q1];
		mockedAxios.put.mockRejectedValueOnce(httpError(409, { error: "This question is open in a session and can no longer be changed." }, `${LIST_URL}/${q1.id}`));
		await openEditor(`${COLLECTION_PAGE}/questions/${q1.id}`);

		await type(promptField(), "Edited");
		await save();

		expect(byId("question-server-error").textContent).toContain("This question is open in a session and can no longer be changed.");
		expect(promptField().value).toBe("Edited");
	});

	test("Save cannot be sent twice while the first is in flight", async () => {
		const pending = deferred();
		mockedAxios.post.mockReturnValueOnce(pending.promise);
		await openEditor();
		await fill("Q", ["A", "B"]);

		await click("question-save");
		await click("question-save");
		expect(mockedAxios.post).toHaveBeenCalledTimes(1);

		pending.resolve({ status: 201, data: { question: mcqQuestion(1) } });
		await settle();
	});
});

describe("question editor: unsaved changes", () => {
	test("leaving with changes asks first; Keep editing stays with the draft intact", async () => {
		await openEditor();
		await type(promptField(), "Half-written");

		byId("question-cancel").focus();
		await click("question-cancel");
		const dialog = openDialog("question-discard-heading");
		expect(dialog).not.toBeNull();
		expect(dialog?.getAttribute("aria-modal")).toBe("true");
		expect(byId("question-discard-heading").textContent).toContain("Discard your changes?");
		expect(activeElement()?.id).toBe("question-discard-cancel");

		await click("question-discard-cancel");
		await settle();
		expect(openDialog("question-discard-heading")).toBeNull();
		expect(router.currentRoute.value.fullPath).toBe(NEW_PAGE);
		expect(promptField().value).toBe("Half-written");
		expect(activeElement()?.id).toBe("question-cancel");
	});

	test("Discard changes leaves, and focus returns to Add on the list", async () => {
		await openEditor();
		await type(optionFields()[0], "Something");

		await click("editor-back");
		expect(openDialog("question-discard-heading")).not.toBeNull();
		await click("question-discard-confirm");
		await settle();

		await reachedCollectionPage();
		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(activeElement()?.id).toBe("add-question-btn");
	});

	test("ticking a checkbox counts as a change", async () => {
		await openEditor();
		await click(correctBoxes()[1]);
		await click("question-cancel");
		expect(openDialog("question-discard-heading")).not.toBeNull();
	});

	test("without changes, Cancel leaves straight away", async () => {
		await openEditor();
		await click("question-cancel");
		await settle();

		expect(openDialog("question-discard-heading")).toBeNull();
		await reachedCollectionPage();
	});

	test("closing the tab with changes asks through the browser; without changes it does not", async () => {
		await openEditor();
		const clean = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(clean);
		expect(clean.defaultPrevented).toBe(false);

		await type(promptField(), "Unsaved");
		const dirty = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(dirty);
		expect(dirty.defaultPrevented).toBe(true);
	});

	test("after saving, leaving does not ask", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1) } });
		await openEditor();
		await fill("Q", ["A", "B"]);
		await save();
		await settle();

		expect(openDialog("question-discard-heading")).toBeNull();
		await reachedCollectionPage();
	});
});
