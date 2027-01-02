import { type OwnQaQuestion, QA_CLOSED, QA_QUESTION_NOT_FOUND } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import StudentQa from "../../../src/components/StudentQa.vue";
import { CONNECTION_ERROR_MESSAGE } from "../../../src/api/client";
import { accessibleName, type MockedAxios, settle, uuid, vuetify } from "../../questions";
import { deferred, httpError, networkError } from "../../utils";

// Component tests for the student's Q&A panel (F18) beyond the acceptance
// spec: reading the list, its loading and failure states, and where focus
// goes once a question is withdrawn. axios is the global mock from
// vitest.setup.ts.

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as MockedAxios;

const QA_URL = "/api/participants/me/qa";

const why: OwnQaQuestion = { id: uuid(1), text: "Why?", askedAt: "2026-11-19T10:00:01.000Z" };
const how: OwnQaQuestion = { id: uuid(2), text: "How?", askedAt: "2026-11-19T10:00:02.000Z" };

let wrapper: VueWrapper | undefined;

async function mountPanel(open: boolean, ended = false, prompt?: string) {
	wrapper = mount(StudentQa, {
		props: { open, ended, perMinute: 5, prompt },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

const buttonNamed = (name: string) => [...document.querySelectorAll("button")].find((button) => accessibleName(button) === name);
const field = () => document.querySelector<HTMLInputElement>("input");
const alertText = () => [...document.querySelectorAll("[role=alert]")].map((element) => element.textContent?.trim() ?? "").join(" ");
const statusText = () => document.querySelector("#student-qa-status")?.textContent?.trim() ?? "";

/** A page heading outside the panel, as the join page has, for focus to go to when the panel goes. */
function addPageHeading() {
	const pageHeading = document.createElement("h1");
	pageHeading.textContent = "You’re in as Sam";
	document.body.prepend(pageHeading);
	return pageHeading;
}
const headingNamed = (name: string) => [...document.querySelectorAll<HTMLElement>("h2, h3")].find((heading) => heading.textContent?.trim() === name);

beforeEach(() => {
	document.body.innerHTML = "";
	mockedAxios.get.mockReset();
	mockedAxios.post.mockReset();
	mockedAxios.delete.mockReset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("StudentQa", () => {
	test("reads the student's questions once when it mounts", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		await mountPanel(false);

		expect(mockedAxios.get).toHaveBeenCalledTimes(1);
		expect(mockedAxios.get).toHaveBeenCalledWith(QA_URL, expect.anything());
		expect(buttonNamed("Withdraw: Why?")).toBeDefined();
	});

	test("while the list loads, says so politely under the field", async () => {
		const reply = deferred<unknown>();
		mockedAxios.get.mockReturnValue(reply.promise);
		await mountPanel(true);

		expect(field()).not.toBeNull();
		expect(document.body.textContent).toContain("Loading your questions…");

		reply.resolve({ status: 200, data: { questions: [] } });
		await settle();
		expect(document.body.textContent).not.toContain("Loading your questions…");
	});

	test("a list that cannot be read says why, with Try again, while the student may ask", async () => {
		mockedAxios.get.mockRejectedValueOnce(networkError());
		await mountPanel(true);

		expect(alertText()).toContain(CONNECTION_ERROR_MESSAGE);
		expect(field(), "asking still works").not.toBeNull();

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [why] } });
		buttonNamed("Try again")!.click();
		await settle();

		expect(alertText()).not.toContain(CONNECTION_ERROR_MESSAGE);
		expect(buttonNamed("Withdraw: Why?")).toBeDefined();
	});

	test("a list that could not be read while Q&A was off is read again once it opens", async () => {
		mockedAxios.get.mockRejectedValueOnce(networkError());
		const mounted = await mountPanel(false);
		expect(headingNamed("Ask a question"), "nothing to show while off").toBeUndefined();

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { questions: [why] } });
		await mounted.setProps({ open: true });
		await settle();

		expect(mockedAxios.get).toHaveBeenCalledTimes(2);
		expect(buttonNamed("Withdraw: Why?")).toBeDefined();
	});

	test("with the list closed and empty, shows nothing", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [] } });
		await mountPanel(false);

		expect(headingNamed("Ask a question")).toBeUndefined();
		expect(document.body.textContent).not.toContain(QA_CLOSED);
	});

	test("withdrawing moves focus to the list's heading while questions remain, and to the panel's once none do", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why, how] } });
		mockedAxios.delete.mockResolvedValue({ status: 204, data: "" });
		await mountPanel(true);

		buttonNamed("Withdraw: Why?")!.click();
		await settle();
		expect(document.activeElement).toBe(headingNamed("Your questions"));

		buttonNamed("Withdraw: How?")!.click();
		await settle();
		expect(document.activeElement).toBe(headingNamed("Ask a question"));
	});

	test("a 404 withdrawing removes the question; another failure keeps it and says why in an alert", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why, how] } });
		mockedAxios.delete.mockRejectedValueOnce(httpError(404, { error: QA_QUESTION_NOT_FOUND }, QA_URL));
		mockedAxios.delete.mockRejectedValueOnce(httpError(409, { error: QA_CLOSED }, QA_URL));
		await mountPanel(true);

		buttonNamed("Withdraw: Why?")!.click();
		await settle();
		expect(buttonNamed("Withdraw: Why?")).toBeUndefined();
		expect(alertText()).not.toContain(QA_QUESTION_NOT_FOUND);

		buttonNamed("Withdraw: How?")!.click();
		await settle();
		expect(buttonNamed("Withdraw: How?")).toBeDefined();
		expect(alertText()).toContain(QA_CLOSED);
	});

	test("a Withdraw button is disabled while its request is on its way", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		const reply = deferred<unknown>();
		mockedAxios.delete.mockReturnValue(reply.promise);
		await mountPanel(true);

		buttonNamed("Withdraw: Why?")!.click();
		await settle();
		expect(buttonNamed("Withdraw: Why?")!.disabled).toBe(true);
		buttonNamed("Withdraw: Why?")!.click();

		reply.resolve({ status: 204, data: "" });
		await settle();
		expect(mockedAxios.delete).toHaveBeenCalledTimes(1);
	});

	test("once the session has ended, lists the questions with no Withdraw and says the session has ended", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		await mountPanel(false, true);

		expect(headingNamed("Your questions")).toBeDefined();
		expect(document.body.textContent).toContain("Why?");
		expect(buttonNamed("Withdraw: Why?"), "a withdrawal is always refused once the session has ended").toBeUndefined();
		expect(document.body.textContent).toContain("This session has ended.");
		expect(document.body.textContent).not.toContain(QA_CLOSED);
	});

	test("says politely when questions close and when they open", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		const mounted = await mountPanel(true);
		expect(statusText()).toBe("");

		await mounted.setProps({ open: false });
		await settle();
		expect(statusText()).toBe("Questions are closed.");

		await mounted.setProps({ open: true });
		await settle();
		expect(statusText()).toBe("You can ask questions now.");
	});

	test("does not say questions are closed when the session ends: the page says it has ended", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		const mounted = await mountPanel(true);

		await mounted.setProps({ open: false, ended: true });
		await settle();
		expect(statusText()).toBe("");
	});

	test("closing under a student typing in the field moves focus to the panel's heading", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		const mounted = await mountPanel(true);
		field()!.focus();
		expect(document.activeElement).toBe(field());

		await mounted.setProps({ open: false });
		await settle();
		expect(document.activeElement).toBe(headingNamed("Ask a question"));
	});

	test("closing under a student on Ask moves focus to the panel's heading", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		const mounted = await mountPanel(true);
		buttonNamed("Ask")!.focus();

		await mounted.setProps({ open: false });
		await settle();
		expect(document.activeElement).toBe(headingNamed("Ask a question"));
	});

	test("closing leaves focus alone when it is elsewhere", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		const mounted = await mountPanel(true);
		const withdrawButton = buttonNamed("Withdraw: Why?")!;
		withdrawButton.focus();

		await mounted.setProps({ open: false });
		await settle();
		expect(document.activeElement).toBe(withdrawButton);
	});

	test("closing with nothing asked, so the panel goes from under the field, moves focus to the page's heading", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [] } });
		const mounted = await mountPanel(true);
		const pageHeading = addPageHeading();
		field()!.focus();

		await mounted.setProps({ open: false });
		await settle();
		expect(headingNamed("Ask a question")).toBeUndefined();
		expect(document.activeElement).toBe(pageHeading);
	});

	test("withdrawing the last question while closed, so the panel goes, moves focus to the page's heading", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		mockedAxios.delete.mockResolvedValue({ status: 204, data: "" });
		await mountPanel(false);
		const pageHeading = addPageHeading();

		buttonNamed("Withdraw: Why?")!.click();
		await settle();
		expect(headingNamed("Ask a question")).toBeUndefined();
		expect(document.activeElement).toBe(pageHeading);
	});
});

describe("StudentQa led by a Q&A slot's prompt (F18b)", () => {
	const SLOT_PROMPT = "What would you like to ask about **week three**?";

	test("shows the prompt as Markdown above the field, inside the panel", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [] } });
		await mountPanel(true, false, SLOT_PROMPT);

		const panel = headingNamed("Ask a question")?.closest("section");
		expect(panel?.textContent).toContain("What would you like to ask about");
		expect([...panel!.querySelectorAll("strong")].map((strong) => strong.textContent)).toContain("week three");
		expect(panel!.textContent!.indexOf("What would you like")).toBeLessThan(panel!.textContent!.indexOf("You can ask 5 questions a minute."));
		expect(field()).not.toBeNull();
	});

	test("shows no prompt when none is given", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [] } });
		await mountPanel(true);

		expect(document.body.textContent).not.toContain("week three");
	});

	test("takes the prompt away without losing what was typed or the list", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [why] } });
		await mountPanel(true, false, SLOT_PROMPT);
		const input = field()!;
		input.value = "Half a thought";
		input.dispatchEvent(new Event("input", { bubbles: true }));
		await settle();

		await wrapper!.setProps({ prompt: undefined });
		await settle();

		expect(document.body.textContent).not.toContain("What would you like to ask about");
		expect(field()!.value).toBe("Half a thought");
		expect(buttonNamed("Withdraw: Why?")).toBeDefined();
	});

	test("moves focus to the prompt's heading when the prompt arrives while nothing has focus", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { questions: [] } });
		await mountPanel(true);

		await wrapper!.setProps({ prompt: SLOT_PROMPT });
		await settle();

		const focused = document.activeElement;
		expect(focused).not.toBe(document.body);
		expect(headingNamed("Ask a question")?.closest("section")?.contains(focused)).toBe(true);
		expect(focused?.textContent).toContain("What would you like to ask about");
	});
});

