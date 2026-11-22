import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import CollectionPage from "../../../../src/pages/collections/[id].vue";
import router from "../../../../src/router";
import { resetAuth, setUser } from "../../../../src/stores/auth";
import { deferred, httpError, instructor, networkError } from "../../../utils";

const vuetify = createVuetify({ components, directives });

global.ResizeObserver = require("resize-observer-polyfill");

type Mocked = ReturnType<typeof vi.fn>;
const mockedAxios = axios as unknown as { get: Mocked };

const week3 = {
	id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	title: "Week 3 quiz",
	createdAt: "2026-11-01T09:00:00.000Z",
	updatedAt: "2026-11-10T09:00:00.000Z",
};

let wrapper: VueWrapper | undefined;

async function settle() {
	for (let i = 0; i < 3; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

async function openPage(id: string) {
	await router.push(`/collections/${id}`);
	wrapper = mount(CollectionPage, {
		global: { plugins: [vuetify, router] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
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

describe("collection page", () => {
	test("loads the collection and shows its title as the only h1, with the shared toolbar", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collection: week3 } });
		const page = await openPage(week3.id);

		expect(mockedAxios.get).toHaveBeenCalledWith(`/api/collections/${week3.id}`, expect.anything());
		const headings = page.findAll("h1");
		expect(headings).toHaveLength(1);
		expect(headings[0].text()).toBe("Week 3 quiz");
		expect(page.find("header").text()).toContain("EngageEd");
		expect(page.get("#educator-name").text()).toBe(instructor.displayName);
		expect(page.get("#logout-btn").text()).toBe("Log out");
		expect(page.get("#back-home").attributes("href")).toBe("/EducatorHome");
		expect(page.find("#collection-questions").exists()).toBe(true);
	});

	test("announces loading while the request is in flight", async () => {
		const pending = deferred();
		mockedAxios.get.mockReturnValueOnce(pending.promise);
		const page = await openPage(week3.id);

		expect(page.get("#collection-loading").attributes("role")).toBe("status");
		expect(page.get("#collection-loading").text()).toContain("Loading the collection");
		// The h1 exists from the start, so focus can land on it during navigation.
		expect(page.findAll("h1")).toHaveLength(1);
		expect(page.get("h1").text()).toContain("Loading");

		pending.resolve({ status: 200, data: { collection: week3 } });
		await settle();
		expect(page.get("h1").text()).toBe("Week 3 quiz");
	});

	test("a 404 shows \"Collection not found.\" with a link home", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(404, { error: "Collection not found." }, `/api/collections/${week3.id}`));
		const page = await openPage(week3.id);

		expect(page.get("h1").text()).toBe("Collection not found.");
		const links = page.get("#collection-not-found").findAll("a");
		expect(links.map((a) => a.attributes("href"))).toContain("/EducatorHome");
	});

	test("another failure shows the message and Try again reloads", async () => {
		mockedAxios.get.mockRejectedValueOnce(networkError(`/api/collections/${week3.id}`));
		const page = await openPage(week3.id);

		expect(page.get("#collection-load-error [role=alert]").text()).toContain("Cannot connect to server, please try again later.");

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collection: week3 } });
		await page.get("#collection-retry").trigger("click");
		await settle();
		expect(page.get("h1").text()).toBe("Week 3 quiz");
	});

	test("a 200-character title is shown in full", async () => {
		const long = { ...week3, title: "y".repeat(200) };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collection: long } });
		const page = await openPage(long.id);

		expect(page.get("h1").text()).toBe("y".repeat(200));
	});
});

describe("collection page: title and stale responses", () => {
	const week2 = {
		id: "6fa459ea-ee8a-4ca4-894e-db77e160355e",
		title: "Week 2 quiz",
		createdAt: "2026-10-20T09:00:00.000Z",
		updatedAt: "2026-10-25T09:00:00.000Z",
	};

	test("the document title becomes the collection's title once it loads", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collection: week3 } });
		await openPage(week3.id);

		expect(document.title).toBe("Week 3 quiz – EngageEd");
	});

	test("a 404 titles the page \"Collection not found\"", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(404, { error: "Collection not found." }, `/api/collections/${week2.id}`));
		await openPage(week2.id);

		expect(document.title).toBe("Collection not found – EngageEd");
	});

	test("going from A to B, a slow response for A that arrives after B's is ignored", async () => {
		const a = deferred();
		const b = deferred();
		mockedAxios.get.mockImplementation((url: string) => {
			if (url === `/api/collections/${week3.id}`) {
				return a.promise;
			}
			if (url === `/api/collections/${week2.id}`) {
				return b.promise;
			}
			return Promise.reject(new Error(`unexpected GET ${url}`));
		});
		const page = await openPage(week3.id);

		// The same component instance is reused for the new id.
		await router.push(`/collections/${week2.id}`);
		await settle();
		expect(mockedAxios.get).toHaveBeenCalledWith(`/api/collections/${week2.id}`, expect.anything());

		b.resolve({ status: 200, data: { collection: week2 } });
		await settle();
		expect(page.get("h1").text()).toBe("Week 2 quiz");

		a.resolve({ status: 200, data: { collection: week3 } });
		await settle();
		expect(router.currentRoute.value.path).toBe(`/collections/${week2.id}`);
		expect(page.get("h1").text()).toBe("Week 2 quiz");
		expect(document.title).toBe("Week 2 quiz – EngageEd");
	});

	test("a stale failure for A does not replace B's content with an error", async () => {
		let rejectA!: (error: unknown) => void;
		const aPromise = new Promise((_, reject) => { rejectA = reject; });
		mockedAxios.get.mockImplementation((url: string) => {
			if (url === `/api/collections/${week3.id}`) {
				return aPromise;
			}
			if (url === `/api/collections/${week2.id}`) {
				return Promise.resolve({ status: 200, data: { collection: week2 } });
			}
			return Promise.reject(new Error(`unexpected GET ${url}`));
		});
		const page = await openPage(week3.id);
		await router.push(`/collections/${week2.id}`);
		await settle();

		rejectA(httpError(404, { error: "Collection not found." }, `/api/collections/${week3.id}`));
		await settle();

		expect(page.get("h1").text()).toBe("Week 2 quiz");
		expect(page.find("#collection-not-found").exists()).toBe(false);
	});
});

describe("collection page route", () => {
	test("requires a signed-in instructor", async () => {
		resetAuth();
		mockedAxios.get.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/me"));

		// A path no earlier test visited, so this is a real navigation and the guard runs.
		const other = "9b2f6c1e-5d3a-4e7b-8c9d-0a1b2c3d4e5f";
		await router.push(`/collections/${other}`);

		expect(mockedAxios.get).toHaveBeenCalledWith("/api/auth/me", expect.anything());
		expect(router.currentRoute.value.path).toBe("/");
		expect(router.currentRoute.value.query.returnTo).toBe(`/collections/${other}`);
	});

	test("is declared with requiresAuth", () => {
		const route = router.resolve(`/collections/${week3.id}`);
		expect(route.meta.requiresAuth).toBe(true);
	});
});
