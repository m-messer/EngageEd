import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import EducatorHome from "../../../src/pages/EducatorHome.vue";
import router from "../../../src/router";
import { resetAuth, setUser, useAuth } from "../../../src/stores/auth";
import { deferred, httpError, instructor, networkError } from "../../utils";

const vuetify = createVuetify({
	components,
	directives,
});

global.ResizeObserver = require("resize-observer-polyfill");
// jsdom has no visualViewport; Vuetify's overlays (the dialogs) need one.
Object.defineProperty(window, "visualViewport", {
	value: {
		width: 360,
		height: 740,
		scale: 1,
		offsetLeft: 0,
		offsetTop: 0,
		pageTop: 0,
		pageLeft: 0,
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
	},
	writable: true,
	configurable: true,
});

type Mocked = ReturnType<typeof vi.fn>;
const mockedAxios = axios as unknown as { get: Mocked, post: Mocked, patch: Mocked, delete: Mocked };

const week3 = {
	id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	title: "Week 3 quiz",
	createdAt: "2026-11-01T09:00:00.000Z",
	updatedAt: "2026-11-10T09:00:00.000Z",
};
const week2 = {
	id: "6fa459ea-ee8a-4ca4-894e-db77e160355e",
	title: "Week 2 quiz",
	createdAt: "2026-10-20T09:00:00.000Z",
	updatedAt: "2026-10-25T09:00:00.000Z",
};
const created = {
	id: "16fd2706-8baf-433b-82eb-8c7fada847da",
	title: "Week 4 quiz",
	createdAt: "2026-11-17T09:00:00.000Z",
	updatedAt: "2026-11-17T09:00:00.000Z",
};

const CONFLICT = "This collection has sessions and cannot be deleted.";

let wrapper: VueWrapper | undefined;

function listResponse(collections: unknown[], hasMore = false) {
	return { status: 200, data: { collections, hasMore } };
}

async function settle() {
	for (let i = 0; i < 5; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

async function mountPage() {
	wrapper = mount(EducatorHome, {
		global: {
			plugins: [vuetify, router],
		},
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
	const el = document.getElementById(id);
	if (!el) {
		throw new Error(`no #${id}`);
	}
	return el as T;
}

async function click(id: string) {
	byId(id).click();
	await settle();
}

async function type(id: string, value: string) {
	const el = byId<HTMLInputElement>(id);
	el.value = value;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

function rows(): HTMLLIElement[] {
	return [...document.querySelectorAll<HTMLLIElement>("#collections-list > li")];
}

function rowTitles(): string[] {
	return rows().map((li) => li.querySelector("a")?.textContent?.trim() ?? "");
}

/** The open dialog labelled by the element with this id, or null when it is closed. */
function openDialog(headingId: string): HTMLElement | null {
	const dialog = document.querySelector<HTMLElement>(`[role="dialog"][aria-labelledby="${headingId}"]`);
	return dialog?.classList.contains("v-overlay--active") ? dialog : null;
}

function statusText(): string {
	return byId("collections-status").textContent?.trim() ?? "";
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("EducatorHome", () => {
	beforeEach(() => {
		mockedAxios.get.mockResolvedValue(listResponse([]));
	});

	test("shows the product name, the instructor's name and a log out button", async () => {
		const page = await mountPage();

		expect(page.find("header").text()).toContain("EngageEd");
		expect(page.get("#educator-name").text()).toBe("Ada Lovelace");
		expect(page.get("#logout-btn").text()).toBe("Log out");
		expect(page.findAll("h1")).toHaveLength(1);
	});

	test("log out calls the API, clears the state and returns to /", async () => {
		const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
		const pending = deferred();
		mockedAxios.post.mockReturnValueOnce(pending.promise);
		const page = await mountPage();

		await page.get("#logout-btn").trigger("click");
		expect(page.get("#logout-btn").classes()).toContain("v-btn--loading");
		expect(page.get("#logout-btn").text()).toContain("Log out");

		pending.resolve({ status: 204, data: "" });
		await flushPromises();

		expect(mockedAxios.post).toHaveBeenCalledWith("/api/auth/logout", {}, expect.anything());
		expect(useAuth().user.value).toBeNull();
		expect(replace).toHaveBeenCalledWith("/");
		replace.mockRestore();
	});

	test("log out when the session had already ended still returns to /", async () => {
		const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
		mockedAxios.post.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/logout"));
		const page = await mountPage();

		await page.get("#logout-btn").trigger("click");
		await flushPromises();

		expect(useAuth().user.value).toBeNull();
		expect(replace).toHaveBeenCalledWith("/");
		replace.mockRestore();
	});

	test("log out failing to reach the server shows a message and keeps the instructor signed in", async () => {
		const replace = vi.spyOn(router, "replace");
		mockedAxios.post.mockRejectedValueOnce(networkError("/api/auth/logout"));
		const page = await mountPage();

		await page.get("#logout-btn").trigger("click");
		await flushPromises();

		const alert = page.get("#logout-error");
		expect(alert.text()).toContain("Cannot connect to server, please try again later.");
		expect(alert.attributes("role")).toBe("alert");
		expect(useAuth().user.value).toEqual(instructor);
		expect(replace).not.toHaveBeenCalled();
		replace.mockRestore();
	});
});

describe("EducatorHome collections: states", () => {
	test("loading: announces that the list is loading", async () => {
		const pending = deferred();
		mockedAxios.get.mockReturnValueOnce(pending.promise);
		await mountPage();

		expect(byId("collections-status").getAttribute("role")).toBe("status");
		expect(statusText()).toContain("Loading your collections");
		expect(document.getElementById("collections-list")).toBeNull();

		pending.resolve(listResponse([week3]));
		await settle();
		expect(statusText()).not.toContain("Loading");
		expect(rowTitles()).toEqual(["Week 3 quiz"]);
	});

	test("empty: says there are no collections and offers one create button", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([]));
		await mountPage();

		expect(mockedAxios.get).toHaveBeenCalledWith("/api/collections", expect.anything());
		expect(byId("collections-empty").textContent).toContain("You have no collections yet");
		expect(document.querySelectorAll("#create-collection-btn")).toHaveLength(1);
		expect(byId("create-collection-btn").textContent?.trim()).toBe("Create a collection");
		expect(document.getElementById("collections-list")).toBeNull();
	});

	test("error: shows the server's message, and Try again reloads", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(503, { error: "The service is temporarily unavailable." }, "/api/collections"));
		await mountPage();

		const alert = byId("collections-load-error").querySelector('[role="alert"]');
		expect(alert?.textContent).toContain("The service is temporarily unavailable.");
		expect(document.getElementById("create-collection-btn")).toBeNull();

		mockedAxios.get.mockResolvedValueOnce(listResponse([week3]));
		await click("collections-retry");

		expect(mockedAxios.get).toHaveBeenCalledTimes(2);
		expect(document.getElementById("collections-load-error")).toBeNull();
		expect(rowTitles()).toEqual(["Week 3 quiz"]);
	});

	test("error: a network failure shows the connection message", async () => {
		mockedAxios.get.mockRejectedValueOnce(networkError("/api/collections"));
		await mountPage();

		expect(byId("collections-load-error").textContent).toContain("Cannot connect to server, please try again later.");
	});

	test("populated: a real list of titles, last-updated times and links, in the server's order", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
		await mountPage();

		const list = byId("collections-list");
		expect(list.tagName).toBe("UL");
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);

		const [first] = rows();
		expect(first.querySelector("a")?.getAttribute("href")).toBe(`/collections/${week3.id}`);
		const time = first.querySelector("time");
		expect(time?.getAttribute("datetime")).toBe(week3.updatedAt);
		expect(first.textContent).toContain("Updated");
		expect(byId("create-collection-btn").textContent?.trim()).toBe("New collection");
	});

	test("row actions are named after their collection and are buttons", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
		await mountPage();

		const rename = byId(`rename-${week3.id}`);
		const remove = byId(`delete-${week3.id}`);
		expect(rename.tagName).toBe("BUTTON");
		expect(rename.getAttribute("aria-label")).toBe("Rename Week 3 quiz");
		expect(remove.getAttribute("aria-label")).toBe("Delete Week 3 quiz");
		expect(byId(`rename-${week2.id}`).getAttribute("aria-label")).toBe("Rename Week 2 quiz");
	});

	test("a 200-character title is shown in full", async () => {
		const long = { ...week3, title: "x".repeat(200) };
		mockedAxios.get.mockResolvedValueOnce(listResponse([long]));
		await mountPage();

		expect(rowTitles()).toEqual(["x".repeat(200)]);
		expect(byId(`delete-${long.id}`).getAttribute("aria-label")).toBe(`Delete ${"x".repeat(200)}`);
	});
});

describe("EducatorHome collections: create", () => {
	beforeEach(() => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
	});

	test("the dialog is labelled by its heading and focuses the title field", async () => {
		await mountPage();
		await click("create-collection-btn");

		const dialog = openDialog("create-collection-heading");
		expect(dialog).not.toBeNull();
		expect(dialog?.getAttribute("aria-modal")).toBe("true");
		expect(byId("create-collection-heading").textContent?.trim()).toBe("New collection");
		expect(byId("create-collection-heading").tagName).toBe("H2");
		const field = byId<HTMLInputElement>("create-collection-title");
		expect(document.querySelector(`label[for="create-collection-title"]`)?.textContent).toContain("Title");
		expect(document.activeElement).toBe(field);
	});

	test("creates the collection, adds it to the top, announces it and focuses its link", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { collection: created } });
		await mountPage();
		await click("create-collection-btn");

		await type("create-collection-title", "  Week 4 quiz  ");
		await click("create-collection-submit");

		expect(mockedAxios.post).toHaveBeenCalledWith("/api/collections", { title: "Week 4 quiz" }, expect.anything());
		expect(rowTitles()).toEqual(["Week 4 quiz", "Week 3 quiz", "Week 2 quiz"]);
		expect(mockedAxios.get).toHaveBeenCalledTimes(1);
		expect(openDialog("create-collection-heading")).toBeNull();
		expect(statusText()).toContain("Created “Week 4 quiz”.");
		expect(document.activeElement?.id).toBe(`collection-link-${created.id}`);
	});

	test("from the empty state, the first collection replaces the empty message", async () => {
		mockedAxios.get.mockReset();
		mockedAxios.get.mockResolvedValueOnce(listResponse([]));
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { collection: created } });
		await mountPage();

		await click("create-collection-btn");
		await type("create-collection-title", "Week 4 quiz");
		await click("create-collection-submit");

		expect(document.getElementById("collections-empty")).toBeNull();
		expect(rowTitles()).toEqual(["Week 4 quiz"]);
	});

	test("an empty title is rejected without calling the API", async () => {
		await mountPage();
		await click("create-collection-btn");

		await click("create-collection-submit");

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(openDialog("create-collection-heading")?.textContent).toContain("You must enter a title.");
	});

	test("a 201-character title is rejected without calling the API", async () => {
		await mountPage();
		await click("create-collection-btn");

		await type("create-collection-title", "a".repeat(201));
		await click("create-collection-submit");

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(openDialog("create-collection-heading")?.textContent).toContain("The title must be at most 200 characters long.");
	});

	test("a server error is shown in the form and the dialog stays open", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: "The title must be at most 200 characters long." }, "/api/collections"));
		await mountPage();
		await click("create-collection-btn");

		await type("create-collection-title", "Week 4 quiz");
		await click("create-collection-submit");

		const error = byId("create-collection-error");
		expect(error.getAttribute("role")).toBe("alert");
		expect(error.textContent).toContain("The title must be at most 200 characters long.");
		expect(openDialog("create-collection-heading")).not.toBeNull();
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
	});

	test("submitting twice while the request is in flight sends one request", async () => {
		const pending = deferred();
		mockedAxios.post.mockReturnValueOnce(pending.promise);
		await mountPage();
		await click("create-collection-btn");
		await type("create-collection-title", "Week 4 quiz");

		byId("create-collection-submit").click();
		byId("create-collection-submit").click();
		await settle();
		expect(mockedAxios.post).toHaveBeenCalledTimes(1);

		pending.resolve({ status: 201, data: { collection: created } });
		await settle();
		expect(rowTitles()[0]).toBe("Week 4 quiz");
	});

	test("Cancel closes the dialog, creates nothing and returns focus to the create button", async () => {
		await mountPage();
		byId("create-collection-btn").focus();
		await click("create-collection-btn");

		await click("create-collection-cancel");

		expect(openDialog("create-collection-heading")).toBeNull();
		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(document.activeElement?.id).toBe("create-collection-btn");
	});

	test("Escape closes the dialog", async () => {
		await mountPage();
		await click("create-collection-btn");

		document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();

		expect(openDialog("create-collection-heading")).toBeNull();
	});
});

describe("EducatorHome collections: rename", () => {
	beforeEach(() => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
	});

	test("pre-fills the current title, saves, re-sorts and announces", async () => {
		const renamed = { ...week2, title: "Week 2 review", updatedAt: "2026-11-17T10:00:00.000Z" };
		mockedAxios.patch.mockResolvedValueOnce({ status: 200, data: { collection: renamed } });
		await mountPage();
		byId(`rename-${week2.id}`).focus();
		await click(`rename-${week2.id}`);

		expect(openDialog("rename-collection-heading")).not.toBeNull();
		expect(byId("rename-collection-heading").textContent).toContain("Rename “Week 2 quiz”");
		expect(byId<HTMLInputElement>("rename-collection-title").value).toBe("Week 2 quiz");

		await type("rename-collection-title", "Week 2 review");
		await click("rename-collection-submit");

		expect(mockedAxios.patch).toHaveBeenCalledWith(`/api/collections/${week2.id}`, { title: "Week 2 review" }, expect.anything());
		expect(rowTitles()).toEqual(["Week 2 review", "Week 3 quiz"]);
		expect(statusText()).toContain("Renamed “Week 2 quiz” to “Week 2 review”.");
		expect(openDialog("rename-collection-heading")).toBeNull();
		expect(document.activeElement?.id).toBe(`rename-${week2.id}`);
	});

	test("an emptied title is rejected without calling the API", async () => {
		await mountPage();
		await click(`rename-${week3.id}`);

		await type("rename-collection-title", "   ");
		await click("rename-collection-submit");

		expect(mockedAxios.patch).not.toHaveBeenCalled();
		expect(openDialog("rename-collection-heading")?.textContent).toContain("You must enter a title.");
	});

	test("a 404 removes the collection and says so", async () => {
		mockedAxios.patch.mockRejectedValueOnce(httpError(404, { error: "Collection not found." }, `/api/collections/${week3.id}`));
		await mountPage();
		await click(`rename-${week3.id}`);

		await type("rename-collection-title", "Anything");
		await click("rename-collection-submit");

		expect(rowTitles()).toEqual(["Week 2 quiz"]);
		expect(statusText()).toContain("“Week 3 quiz” no longer exists");
	});
});

describe("EducatorHome collections: delete", () => {
	beforeEach(() => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
	});

	test("the confirmation names the collection and warns that its questions and past sessions go too", async () => {
		await mountPage();
		await click(`delete-${week3.id}`);

		const dialog = openDialog("delete-collection-heading");
		expect(dialog).not.toBeNull();
		expect(byId("delete-collection-heading").textContent).toContain("Delete “Week 3 quiz”?");
		expect(dialog?.textContent).toContain("all of its questions and its past sessions with their responses will be deleted");
		expect(mockedAxios.delete).not.toHaveBeenCalled();
	});

	test("Cancel deletes nothing and returns focus to the delete button", async () => {
		await mountPage();
		byId(`delete-${week3.id}`).focus();
		await click(`delete-${week3.id}`);

		await click("delete-collection-cancel");

		expect(mockedAxios.delete).not.toHaveBeenCalled();
		expect(openDialog("delete-collection-heading")).toBeNull();
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
		expect(document.activeElement?.id).toBe(`delete-${week3.id}`);
	});

	test("confirming deletes it, removes the row and announces it", async () => {
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });
		await mountPage();
		await click(`delete-${week3.id}`);

		await click("delete-collection-confirm");

		expect(mockedAxios.delete).toHaveBeenCalledWith(
			`/api/collections/${week3.id}`,
			expect.objectContaining({ data: {}, headers: expect.objectContaining({ "Content-Type": "application/json" }) }),
		);
		expect(rowTitles()).toEqual(["Week 2 quiz"]);
		expect(statusText()).toContain("Deleted “Week 3 quiz”.");
	});

	test("a 409 keeps the row and shows the server's message", async () => {
		mockedAxios.delete.mockRejectedValueOnce(httpError(409, { error: CONFLICT }, `/api/collections/${week3.id}`));
		await mountPage();
		await click(`delete-${week3.id}`);

		await click("delete-collection-confirm");

		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
		const alert = byId("collections-action-error");
		expect(alert.getAttribute("role")).toBe("alert");
		expect(alert.textContent).toContain(CONFLICT);
	});

	test("a 404 removes the row and says it no longer exists", async () => {
		mockedAxios.delete.mockRejectedValueOnce(httpError(404, { error: "Collection not found." }, `/api/collections/${week3.id}`));
		await mountPage();
		await click(`delete-${week3.id}`);

		await click("delete-collection-confirm");

		expect(rowTitles()).toEqual(["Week 2 quiz"]);
		expect(statusText()).toContain("“Week 3 quiz” no longer exists");
	});

	test("other rows stay usable while one delete is in flight, and the busy row cannot be deleted twice", async () => {
		const pending = deferred();
		mockedAxios.delete.mockReturnValueOnce(pending.promise);
		await mountPage();
		await click(`delete-${week3.id}`);
		await click("delete-collection-confirm");

		expect(rows()[0].getAttribute("aria-busy")).toBe("true");
		expect(byId<HTMLButtonElement>(`rename-${week3.id}`).disabled).toBe(true);
		expect(byId<HTMLButtonElement>(`rename-${week2.id}`).disabled).toBe(false);

		// Asking again for the busy row sends nothing more.
		await click(`delete-${week3.id}`);
		await click("delete-collection-confirm");
		expect(mockedAxios.delete).toHaveBeenCalledTimes(1);

		// Another row can be renamed meanwhile.
		await click(`rename-${week2.id}`);
		expect(openDialog("rename-collection-heading")).not.toBeNull();
		await click("rename-collection-cancel");

		pending.resolve({ status: 204, data: "" });
		await settle();
		expect(rowTitles()).toEqual(["Week 2 quiz"]);
	});
});

describe("EducatorHome collections: review fixes", () => {
	test("the list keeps list semantics with role=list", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
		await mountPage();

		expect(byId("collections-list").getAttribute("role")).toBe("list");
	});

	test("hasMore: a plain-text note says only the 500 most recent are shown", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2], true));
		await mountPage();

		const note = byId("collections-capped");
		expect(note.textContent?.trim()).toBe("Showing your 500 most recently updated collections.");
		expect(note.closest("[role=alert]")).toBeNull();
	});

	test("no note when the list is complete", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2], false));
		await mountPage();

		expect(document.getElementById("collections-capped")).toBeNull();
	});

	test("the delete confirmation starts with focus on Cancel", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
		await mountPage();
		await click(`delete-${week3.id}`);

		expect(document.activeElement?.id).toBe("delete-collection-cancel");
	});

	test("the server's error describes the field while shown, alongside the field's own messages", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: "That title is not allowed." }, "/api/collections"));
		await mountPage();
		await click("create-collection-btn");
		const field = byId<HTMLInputElement>("create-collection-title");
		expect(field.getAttribute("aria-describedby")).toBe("create-collection-title-messages");
		expect(document.getElementById("create-collection-title-messages")).not.toBeNull();

		await type("create-collection-title", "Week 4 quiz");
		await click("create-collection-submit");

		const ids = field.getAttribute("aria-describedby")?.split(/\s+/) ?? [];
		expect(ids).toEqual(["create-collection-title-messages", "create-collection-error"]);
		expect(byId("create-collection-error").textContent).toContain("That title is not allowed.");

		// Reopening clears the error and the extra description.
		await click("create-collection-cancel");
		await click("create-collection-btn");
		expect(document.getElementById("create-collection-error")).toBeNull();
		expect(byId("create-collection-title").getAttribute("aria-describedby")).toBe("create-collection-title-messages");
	});

	test("the counter counts the trimmed title, as the rule does", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([week3, week2]));
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { collection: { ...created, title: "a".repeat(200) } } });
		await mountPage();
		await click("create-collection-btn");

		await type("create-collection-title", `${"a".repeat(200)} `);
		const dialog = openDialog("create-collection-heading");
		expect(dialog?.querySelector(".v-counter")?.textContent?.replace(/\s/g, "")).toBe("200/200");

		await click("create-collection-submit");
		expect(mockedAxios.post).toHaveBeenCalledWith("/api/collections", { title: "a".repeat(200) }, expect.anything());
	});

	test("the page's h1 is programmatically focusable", async () => {
		mockedAxios.get.mockResolvedValueOnce(listResponse([]));
		await mountPage();

		expect(document.querySelector("h1")?.getAttribute("tabindex")).toBe("-1");
	});
});

describe("EducatorHome collections: delete says how many past sessions go with the collection (criterion 6)", () => {
	function sessionSummary(index: number) {
		return {
			id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
			status: "ended",
			startedAt: "2026-11-17T10:30:00.000Z",
			endedAt: "2026-11-17T11:15:00.000Z",
			participantCount: 5,
			shownQuestionCount: 3,
		};
	}

	/** Serves the collection list, and the given reply for a collection's session history. */
	function serve(history: { sessions: unknown[], nextCursor: string | null } | Error) {
		mockedAxios.get.mockImplementation((url: string) => {
			if (url === "/api/collections") {
				return Promise.resolve(listResponse([week3, week2]));
			}
			if (url.startsWith(`/api/collections/${week3.id}/sessions`)) {
				return history instanceof Error ? Promise.reject(history) : Promise.resolve({ status: 200, data: history });
			}
			return Promise.reject(new Error(`unexpected GET ${url}`));
		});
	}

	function dialogText(): string {
		return openDialog("delete-collection-heading")?.textContent ?? "";
	}

	test("opening the confirmation reads the collection's session history and gives the count", async () => {
		serve({ sessions: [sessionSummary(1), sessionSummary(2), sessionSummary(3)], nextCursor: null });
		await mountPage();
		await click(`delete-${week3.id}`);

		expect(mockedAxios.get.mock.calls.some(([url]) => String(url).startsWith(`/api/collections/${week3.id}/sessions`))).toBe(true);
		expect(dialogText()).toContain("3 past sessions");
	});

	test("one past session is singular", async () => {
		serve({ sessions: [sessionSummary(1)], nextCursor: null });
		await mountPage();
		await click(`delete-${week3.id}`);

		expect(dialogText()).toContain("1 past session");
		expect(dialogText()).not.toContain("1 past sessions");
	});

	test("a collection with more than one page says \"20 or more\" rather than a count that is too low", async () => {
		const page = Array.from({ length: 20 }, (_, index) => sessionSummary(index + 1));
		serve({ sessions: page, nextCursor: "more" });
		await mountPage();
		await click(`delete-${week3.id}`);

		expect(dialogText()).toContain("20 or more past sessions");
	});

	test("a collection with no sessions does not claim any are deleted", async () => {
		serve({ sessions: [], nextCursor: null });
		await mountPage();
		await click(`delete-${week3.id}`);

		expect(dialogText()).not.toContain("0 past sessions");
		expect(dialogText()).toContain("all of its questions");
	});

	test("when the count cannot be read the confirmation still opens and Delete still works", async () => {
		serve(networkError(`/api/collections/${week3.id}/sessions`));
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });
		await mountPage();
		await click(`delete-${week3.id}`);

		expect(openDialog("delete-collection-heading")).not.toBeNull();
		expect(dialogText()).toContain("all of its questions and its past sessions with their responses will be deleted");

		await click("delete-collection-confirm");
		expect(mockedAxios.delete).toHaveBeenCalledWith(`/api/collections/${week3.id}`, expect.anything());
	});

	test("no student name or answer is read to give the count", async () => {
		serve({ sessions: [sessionSummary(1)], nextCursor: null });
		await mountPage();
		await click(`delete-${week3.id}`);

		const requested = mockedAxios.get.mock.calls.map(([url]) => String(url));
		expect(requested.filter((url) => url.includes("participants") || url.includes("responses") || url.includes("results"))).toEqual([]);
	});
});
