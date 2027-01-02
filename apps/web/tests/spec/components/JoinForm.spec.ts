import { flushPromises, mount } from "@vue/test-utils";
import axios from "axios";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import JoinForm from "../../../src/components/JoinForm.vue";
import type { MockedAxios } from "../../questionFixtures";
import { deferred, httpError, networkError } from "../../utils";

const mockedAxios = axios as unknown as MockedAxios;
const vuetify = createVuetify({ components, directives });

global.ResizeObserver = require("resize-observer-polyfill");
beforeAll(() => {
	Object.defineProperty(window, "visualViewport", {
		value: { width: 360, height: 740, scale: 1, offsetLeft: 0, offsetTop: 0, pageTop: 0, pageLeft: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() },
		writable: true,
	});
});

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

function mountForm(props: { code?: string } = {}) {
	return mount(JoinForm, { props, global: { plugins: [vuetify] }, attachTo: document.body });
}

/** The text of what the field's aria-describedby points at. */
function described(input: Element) {
	return (input.getAttribute("aria-describedby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
}

async function submit(wrapper: ReturnType<typeof mountForm>) {
	await wrapper.get("form").trigger("submit");
	await flushPromises();
	await new Promise((resolve) => setTimeout(resolve, 0));
	await flushPromises();
}

describe("JoinForm without a code", () => {
	test("has a labelled join code field and name field, and a Join button", () => {
		const wrapper = mountForm();

		expect(wrapper.get<HTMLInputElement>("#join-code-field").element.labels?.[0]?.textContent).toMatch(/join code/i);
		expect(wrapper.get<HTMLInputElement>("#join-name-field").element.labels?.[0]?.textContent).toMatch(/name/i);
		expect(wrapper.get("button[type=submit]").text()).toMatch(/^Join\b/);
		wrapper.unmount();
	});

	test("posts the code as the contract normalises it and emits the participant and session", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: joined });
		const wrapper = mountForm();

		await wrapper.get("#join-code-field").setValue(" k7px3m ");
		await wrapper.get("#join-name-field").setValue(" Sam ");
		await submit(wrapper);

		expect(mockedAxios.post).toHaveBeenCalledWith("/api/participants", { joinCode: "K7PX3M", displayName: "Sam" }, expect.anything());
		expect(wrapper.emitted("joined")).toEqual([[joined]]);
		wrapper.unmount();
	});

	test("refuses a malformed code at the code field without posting", async () => {
		const wrapper = mountForm();

		await wrapper.get("#join-code-field").setValue("ABC");
		await wrapper.get("#join-name-field").setValue("Sam");
		await submit(wrapper);

		expect(described(wrapper.get("#join-code-field").element)).toContain("A join code is 6 letters and digits.");
		expect(mockedAxios.post).not.toHaveBeenCalled();
		wrapper.unmount();
	});

	test("shows the API's error at the code field, keeps the name, and clears it when the code changes", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(404, { error: "No live session has that join code." }, "/api/participants"));
		const wrapper = mountForm();

		await wrapper.get("#join-code-field").setValue("ZZZZZZ");
		await wrapper.get("#join-name-field").setValue("Sam");
		await submit(wrapper);

		const code = wrapper.get("#join-code-field");
		expect(described(code.element)).toContain("No live session has that join code.");
		expect((wrapper.get("#join-name-field").element as HTMLInputElement).value).toBe("Sam");

		await code.setValue("K7PX3N");
		await flushPromises();
		expect(described(code.element)).not.toContain("No live session has that join code.");
		wrapper.unmount();
	});

	test("shows a 400 from the API at the code field", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: "A join code is 6 letters and digits." }, "/api/participants"));
		const wrapper = mountForm();

		await wrapper.get("#join-code-field").setValue("K7PX3M");
		await wrapper.get("#join-name-field").setValue("Sam");
		await submit(wrapper);

		expect(described(wrapper.get("#join-code-field").element)).toContain("A join code is 6 letters and digits.");
		expect(wrapper.find("#join-error").exists()).toBe(false);
		wrapper.unmount();
	});

	test.each([
		["too many joins (429)", () => httpError(429, { error: "Too many attempts to join. Try again in a few minutes." }, "/api/participants"), "Too many attempts to join."],
		["an outage (503)", () => httpError(503, { error: "The service is unavailable. Try again shortly." }, "/api/participants"), "The service is unavailable."],
		["no connection", () => networkError("/api/participants"), "Cannot connect to server"],
	])("shows %s in an alert, not at the code field, keeping what was typed", async (_what, failure, message) => {
		mockedAxios.post.mockRejectedValueOnce(failure());
		const wrapper = mountForm();

		await wrapper.get("#join-code-field").setValue("K7PX3M");
		await wrapper.get("#join-name-field").setValue("Sam");
		await submit(wrapper);

		const alert = wrapper.get("#join-error");
		expect(alert.attributes("role")).toBe("alert");
		expect(alert.text()).toContain(message);
		expect(described(wrapper.get("#join-code-field").element)).not.toContain(message);
		expect((wrapper.get("#join-code-field").element as HTMLInputElement).value).toBe("K7PX3M");
		expect((wrapper.get("#join-name-field").element as HTMLInputElement).value).toBe("Sam");
		wrapper.unmount();
	});
});

describe("JoinForm with a code", () => {
	test("shows the code and asks only for the name", () => {
		const wrapper = mountForm({ code: "K7PX3M" });

		expect(wrapper.find("#join-code-field").exists()).toBe(false);
		expect(wrapper.text()).toContain("K7PX3M");
		expect(wrapper.findAll("input")).toHaveLength(1);
		wrapper.unmount();
	});

	test("posts that code and shows a failure in an alert, keeping the name", async () => {
		mockedAxios.post.mockRejectedValueOnce(networkError("/api/participants"));
		const wrapper = mountForm({ code: "K7PX3M" });

		await wrapper.get("#join-name-field").setValue("Sam");
		await submit(wrapper);

		expect(mockedAxios.post).toHaveBeenCalledWith("/api/participants", { joinCode: "K7PX3M", displayName: "Sam" }, expect.anything());
		const alert = wrapper.get("#join-error");
		expect(alert.attributes("role")).toBe("alert");
		expect(alert.text()).toContain("Cannot connect to server");
		expect((wrapper.get("#join-name-field").element as HTMLInputElement).value).toBe("Sam");
		wrapper.unmount();
	});

	test("joins once when submitted again while the first join is on its way", async () => {
		const pending = deferred<unknown>();
		mockedAxios.post.mockReturnValueOnce(pending.promise);
		const wrapper = mountForm({ code: "K7PX3M" });

		await wrapper.get("#join-name-field").setValue("Sam");
		await submit(wrapper);
		await submit(wrapper);
		pending.resolve({ status: 201, data: joined });
		await flushPromises();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect(wrapper.emitted("joined")).toHaveLength(1);
		wrapper.unmount();
	});
});
