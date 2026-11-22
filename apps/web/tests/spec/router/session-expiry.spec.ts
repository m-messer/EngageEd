import type { VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { bootApp, type MockedAxios, settle, stubVisualViewport } from "../../boot";
import { httpError } from "../../utils";

// A 401 from a collections call while the instructor is mid-action. axios is
// mocked, so there is no real interceptor chain; instead each mocked call
// rejects through the response handler the app itself registered with
// `axios.interceptors.response.use` (the real `createUnauthorizedHandler`
// wired to the real guard callback, store and router). Only the step where
// axios hands a failed response to its interceptors is simulated.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const week3 = {
	id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	title: "Week 3 quiz",
	createdAt: "2026-11-01T09:00:00.000Z",
	updatedAt: "2026-11-10T09:00:00.000Z",
};

let wrapper: VueWrapper | undefined;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeEach(() => {
	document.body.innerHTML = "";
	unhandled.length = 0;
	process.on("unhandledRejection", onUnhandled);
});

afterEach(() => {
	process.off("unhandledRejection", onUnhandled);
	wrapper?.unmount();
	wrapper = undefined;
});

/** The rejected-response handler the app registered on axios. */
function registeredHandler(axios: MockedAxios): (error: unknown) => Promise<never> {
	const calls = axios.interceptors.response.use.mock.calls;
	expect(calls).toHaveLength(1);
	const handler = calls[0][1];
	expect(typeof handler).toBe("function");
	return handler;
}

function sessionEnded(axios: MockedAxios, url: string) {
	const handler = registeredHandler(axios);
	return () => handler(httpError(401, { error: "You are not signed in." }, url));
}

function click(id: string) {
	const el = document.getElementById(id);
	if (!el) {
		throw new Error(`no #${id}`);
	}
	el.click();
}

async function expectSignedOutCleanly(app: Awaited<ReturnType<typeof bootApp>>) {
	// The sign-in page is lazy-loaded; the first load can take a while under test.
	await vi.waitFor(() => expect(app.router.currentRoute.value.path).toBe("/"), { timeout: 10_000 });
	await settle();
	expect(app.store.useAuth().user.value).toBeNull();
	expect(app.router.currentRoute.value.path).toBe("/");
	expect(app.router.currentRoute.value.query.returnTo).toBe("/EducatorHome");
	expect(document.getElementById("session-notice")?.textContent).toContain("Your session has ended");
	expect(document.querySelector(".v-overlay--active"), "no dialog left open").toBeNull();
	expect(document.documentElement.classList.contains("v-overlay-scroll-blocked"), "page scrolling not left blocked").toBe(false);
	expect(document.title).toBe("Sign in – EngageEd");
	expect(unhandled).toEqual([]);
}

describe("a 401 from a collections call mid-action", () => {
	test("while the create dialog is submitting: back to sign-in with a redirect, dialog gone", async () => {
		const app = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;
		app.axios.post.mockImplementation(sessionEnded(app.axios, "/api/collections"));

		click("create-collection-btn");
		await settle();
		const field = document.getElementById("create-collection-title") as HTMLInputElement;
		field.value = "Week 4 quiz";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		await settle();
		click("create-collection-submit");
		await settle();

		expect(app.axios.post).toHaveBeenCalledWith("/api/collections", { title: "Week 4 quiz" }, expect.anything());
		await expectSignedOutCleanly(app);
	});

	test("while the rename dialog is submitting", async () => {
		const app = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;
		app.axios.patch.mockImplementation(sessionEnded(app.axios, `/api/collections/${week3.id}`));

		click(`rename-${week3.id}`);
		await settle();
		click("rename-collection-submit");
		await settle();

		expect(app.axios.patch).toHaveBeenCalledTimes(1);
		await expectSignedOutCleanly(app);
	});

	test("while a delete is in flight after confirming", async () => {
		const app = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;
		app.axios.delete.mockImplementation(sessionEnded(app.axios, `/api/collections/${week3.id}`));

		click(`delete-${week3.id}`);
		await settle();
		click("delete-collection-confirm");
		await settle();

		expect(app.axios.delete).toHaveBeenCalledTimes(1);
		await expectSignedOutCleanly(app);
	});
});
