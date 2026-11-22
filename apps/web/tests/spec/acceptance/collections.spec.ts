import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { httpError, instructor, networkError } from "../../utils";

// Acceptance tests for F4 "Collections + educator home" (web), written from
// the acceptance criteria. Each test boots the whole app (App.vue, the real
// router with its guard, the real store and pages) on fresh modules, with
// only axios mocked, and finds controls the way assistive technology would:
// by role, accessible name and label rather than by implementation ids.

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
type Axios = { get: Mocked, post: Mocked, patch: Mocked, delete: Mocked };

type Item = { id: string, title: string, createdAt: string, updatedAt: string };

const week3: Item = {
	id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	title: "Week 3 quiz",
	createdAt: "2026-11-01T09:00:00.000Z",
	updatedAt: "2026-11-10T09:00:00.000Z",
};
const week2: Item = {
	id: "6fa459ea-ee8a-4ca4-894e-db77e160355e",
	title: "Week 2 quiz",
	createdAt: "2026-10-20T09:00:00.000Z",
	updatedAt: "2026-10-25T09:00:00.000Z",
};
const fresh: Item = {
	id: "16fd2706-8baf-433b-82eb-8c7fada847da",
	title: "Week 4 quiz",
	createdAt: "2026-11-17T09:00:00.000Z",
	updatedAt: "2026-11-17T09:00:00.000Z",
};

const COLLECTIONS = "/api/collections";
const NOT_FOUND = { error: "Collection not found." };
const SIGNED_OUT = () => httpError(401, { error: "Not signed in." }, "/api/auth/me");

let wrapper: VueWrapper | undefined;

/**
 * The fake server behind axios.get: /me answers for the signed-in state, the
 * list and each collection from `items` unless a test overrides `listReply`.
 */
type Server = {
	signedIn: boolean
	items: Item[]
	listReply?: () => Promise<unknown>
};

function serve(axios: Axios, server: Server) {
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			if (!server.signedIn) {
				throw SIGNED_OUT();
			}
			return { status: 200, data: { user: instructor } };
		}
		if (url === COLLECTIONS) {
			if (server.listReply) {
				return server.listReply();
			}
			return { status: 200, data: { collections: server.items, hasMore: false } };
		}
		// F5's question list on the collection page; these tests do not look at it.
		if (/^\/api\/collections\/[^/]+\/questions$/.test(url)) {
			return { status: 200, data: { questions: [] } };
		}
		const match = /^\/api\/collections\/(.+)$/.exec(url);
		if (match) {
			const found = server.items.find((c) => c.id === decodeURIComponent(match[1]));
			if (!found) {
				throw httpError(404, NOT_FOUND, url);
			}
			return { status: 200, data: { collection: found } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

async function boot(path: string, server: Partial<Server> = {}) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as Axios;
	const state: Server = { signedIn: true, items: [week3, week2], ...server };
	serve(axios, state);
	const { createVuetify } = await import("vuetify");
	const components = await import("vuetify/components");
	const directives = await import("vuetify/directives");
	const router = (await import("../../../src/router")).default;
	const App = (await import("../../../src/App.vue")).default;

	await router.push(path);
	wrapper = mount(App, {
		global: { plugins: [createVuetify({ components, directives }), router] },
		attachTo: document.body,
	});
	await router.isReady();
	await settle();
	return { axios, router, state };
}

async function settle() {
	for (let i = 0; i < 6; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

function collectionGets(axios: Axios, url = COLLECTIONS) {
	return axios.get.mock.calls.filter(([u]) => u === url).length;
}

// Accessibility-tree style queries.

function accessibleName(el: Element): string {
	const labelledBy = el.getAttribute("aria-labelledby");
	if (labelledBy) {
		const text = labelledBy
			.split(/\s+/)
			.map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
			.join(" ")
			.trim();
		if (text) {
			return text;
		}
	}
	const ariaLabel = el.getAttribute("aria-label")?.trim();
	if (ariaLabel) {
		return ariaLabel;
	}
	if (el.id) {
		const label = [...document.querySelectorAll("label")]
			.filter((l) => l.htmlFor === el.id)
			.map((l) => l.textContent?.trim() ?? "")
			.find(Boolean);
		if (label) {
			return label;
		}
	}
	const wrapping = el.closest("label")?.textContent?.trim();
	if (wrapping) {
		return wrapping;
	}
	if (el instanceof HTMLInputElement) {
		return "";
	}
	return el.textContent?.replace(/\s+/g, " ").trim() ?? "";
}

function isHidden(el: Element): boolean {
	for (let node: Element | null = el; node; node = node.parentElement) {
		if (node.getAttribute("aria-hidden") === "true") {
			return true;
		}
		if (node instanceof HTMLElement && node.style.display === "none") {
			return true;
		}
		if (node.classList.contains("v-overlay") && !node.classList.contains("v-overlay--active")) {
			return true;
		}
	}
	return false;
}

function controls(scope: ParentNode = document): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("button, a[href], [role=button], [role=link]")].filter((el) => !isHidden(el));
}

function control(name: RegExp | string, scope: ParentNode = document): HTMLElement {
	const matches = controls(scope).filter((el) => {
		const n = accessibleName(el);
		return typeof name === "string" ? n === name : name.test(n);
	});
	if (matches.length === 0) {
		throw new Error(`no control named ${name}; have: ${controls(scope).map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
	}
	return matches[0];
}

function queryControl(name: RegExp, scope: ParentNode = document): HTMLElement | undefined {
	return controls(scope).find((el) => name.test(accessibleName(el)));
}

async function press(name: RegExp | string, scope: ParentNode = document) {
	control(name, scope).click();
	await settle();
}

function openDialogs(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[role=dialog], [role=alertdialog]")].filter((el) => !isHidden(el));
}

function theDialog(): HTMLElement {
	const open = openDialogs();
	expect(open, "exactly one open dialog").toHaveLength(1);
	return open[0];
}

function textField(scope: ParentNode): HTMLInputElement {
	const inputs = [...scope.querySelectorAll<HTMLInputElement>("input:not([type=hidden])")];
	expect(inputs, "one text field in the dialog").toHaveLength(1);
	return inputs[0];
}

async function type(el: HTMLInputElement, value: string) {
	el.value = value;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

/** Submits the dialog's form as a user would: its submit button. */
async function submitDialog(dialog: HTMLElement) {
	const submit = dialog.querySelector<HTMLButtonElement>("button[type=submit]");
	expect(submit, "the dialog has a submit button").not.toBeNull();
	submit?.click();
	await settle();
}

function collectionList(): HTMLElement {
	const lists = [...document.querySelectorAll<HTMLElement>("main ul, main ol, ul, ol")].filter(
		(list) => !isHidden(list) && [...list.children].some((li) => li.querySelector("a[href*='/collections/']")),
	);
	expect(lists.length, "a list element holding the collections").toBeGreaterThan(0);
	return lists[0];
}

function rows(): HTMLLIElement[] {
	const list = collectionList();
	const items = [...list.children];
	expect(items.every((child) => child.tagName === "LI"), "the list's children are li").toBe(true);
	return items as HTMLLIElement[];
}

function rowTitles(): string[] {
	return rows().map((li) => li.querySelector("a")?.textContent?.trim() ?? "");
}

function rowFor(title: string): HTMLLIElement {
	const row = rows().find((li) => li.querySelector("a")?.textContent?.trim() === title);
	if (!row) {
		throw new Error(`no row "${title}" in ${JSON.stringify(rowTitles())}`);
	}
	return row;
}

function inLiveRegion(el: Element | null, roles: string[]): boolean {
	for (let node = el; node; node = node.parentElement) {
		const role = node.getAttribute("role");
		const live = node.getAttribute("aria-live");
		if ((role && roles.includes(role)) || (live && live !== "off" && roles.includes(live === "assertive" ? "alert" : "status"))) {
			return true;
		}
	}
	return false;
}

function innermost(text: string | RegExp): Element | null {
	const has = (el: Element) => (typeof text === "string" ? el.textContent?.includes(text) : text.test(el.textContent ?? "")) ?? false;
	const all = [...document.body.querySelectorAll("*")].filter((el) => has(el) && !isHidden(el));
	return all.find((el) => ![...el.children].some(has)) ?? null;
}

function h1s(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("h1, [role=heading][aria-level='1']")].filter((el) => !isHidden(el));
}

async function openCreate() {
	await press(/new collection|create/i);
	return theDialog();
}

beforeEach(() => {
	document.body.innerHTML = "";
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("AC12: signed-out visitors are sent to sign in and then reach the page they asked for", () => {
	/**
	 * Follows the sign-in link the way a browser would: single sign-on is a full
	 * page load, so the provider's round trip ends with the app booting afresh,
	 * signed in, at the link's `returnTo`.
	 */
	async function signIn(state: Server, expectedReturnTo: string) {
		const link = document.querySelector<HTMLAnchorElement>("a[href^='/api/auth/login']");
		expect(link).not.toBeNull();
		const url = new URL(link!.getAttribute("href")!, "http://localhost");
		expect(url.searchParams.get("returnTo")).toBe(expectedReturnTo);

		wrapper?.unmount();
		document.body.innerHTML = "";
		return boot(url.searchParams.get("returnTo")!, { ...state, signedIn: true });
	}

	test("/EducatorHome: to sign-in without loading collections, then back to the list", async () => {
		const { axios, router, state } = await boot("/EducatorHome", { signedIn: false });

		expect(router.currentRoute.value.path).toBe("/");
		expect(collectionGets(axios)).toBe(0);
		expect(document.body.textContent).not.toContain("Week 3 quiz");

		const after = await signIn(state, "/EducatorHome");

		await vi.waitFor(() => expect(after.router.currentRoute.value.path).toBe("/EducatorHome"));
		await settle();
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
	});

	test("/collections/<id>: to sign-in without loading it, then to that collection", async () => {
		const { axios, router, state } = await boot(`/collections/${week2.id}`, { signedIn: false });

		expect(router.currentRoute.value.path).toBe("/");
		expect(collectionGets(axios, `${COLLECTIONS}/${week2.id}`)).toBe(0);
		expect(document.body.textContent).not.toContain("Week 2 quiz");

		const after = await signIn(state, `/collections/${week2.id}`);

		// The collection page is lazy-loaded; its first transform in a busy worker can take over the 1 s default.
		await vi.waitFor(() => expect(after.router.currentRoute.value.path).toBe(`/collections/${week2.id}`), { timeout: 5000 });
		await settle();
		expect(h1s().map((h) => h.textContent?.trim())).toEqual(["Week 2 quiz"]);
	});
});

describe("AC13: the home page lists collections, has an empty state, and recovers from a failed load", () => {
	test("shows the instructor's collections in the server's order", async () => {
		await boot("/EducatorHome");
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
	});

	test("says explicitly when there are none, and offers a way to create one", async () => {
		await boot("/EducatorHome", { items: [] });
		expect(document.body.textContent).toMatch(/no collections/i);
		expect(document.querySelectorAll("a[href*='/collections/']")).toHaveLength(0);
		expect(queryControl(/new collection|create/i)).toBeDefined();
	});

	test("shows the server's error with a retry, and retrying shows the list", async () => {
		let fail = true;
		const { axios } = await boot("/EducatorHome", {
			listReply: async () => {
				if (fail) {
					throw httpError(500, { error: "Something went wrong on our side." }, COLLECTIONS);
				}
				return { status: 200, data: { collections: [week3, week2], hasMore: false } };
			},
		});

		const message = innermost("Something went wrong on our side.");
		expect(message).not.toBeNull();
		expect(inLiveRegion(message, ["alert"])).toBe(true);
		expect(document.body.textContent).not.toMatch(/no collections/i);
		const retry = control(/try again|retry/i);
		expect(retry.tagName).toBe("BUTTON");

		fail = false;
		retry.click();
		await settle();

		expect(collectionGets(axios)).toBe(2);
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
		expect(innermost("Something went wrong on our side.")).toBeNull();
	});

	test("a network failure also shows an error with a retry", async () => {
		await boot("/EducatorHome", { listReply: async () => { throw networkError(COLLECTIONS); } });
		expect(document.querySelector("[role=alert]")?.textContent?.trim()).toBeTruthy();
		expect(queryControl(/try again|retry/i)).toBeDefined();
	});

	test("a body that is not the contract's shape is treated as an error, not an empty list", async () => {
		await boot("/EducatorHome", { listReply: async () => ({ status: 200, data: { collections: [{ id: 1 }] } }) });
		expect(document.body.textContent).not.toMatch(/no collections/i);
		expect(queryControl(/try again|retry/i)).toBeDefined();
	});
});

describe("AC14: creating a collection", () => {
	test("sends { title } to POST /api/collections and puts the new one first without reloading the list", async () => {
		const { axios } = await boot("/EducatorHome");
		axios.post.mockResolvedValueOnce({ status: 201, data: { collection: fresh } });

		const dialog = await openCreate();
		await type(textField(dialog), "Week 4 quiz");
		await submitDialog(dialog);

		expect(axios.post).toHaveBeenCalledTimes(1);
		const [url, body] = axios.post.mock.calls[0];
		expect(url).toBe(COLLECTIONS);
		expect(body).toEqual({ title: "Week 4 quiz" });
		expect(rowTitles()).toEqual(["Week 4 quiz", "Week 3 quiz", "Week 2 quiz"]);
		expect(collectionGets(axios)).toBe(1);
		expect(openDialogs()).toHaveLength(0);
		const announced = [...document.querySelectorAll("[role=status], [aria-live=polite]")].find((el) =>
			el.textContent?.includes("Week 4 quiz"),
		);
		expect(announced, "the creation is announced in a status region").toBeDefined();
	});

	test("trims the typed title before sending it", async () => {
		const { axios } = await boot("/EducatorHome");
		axios.post.mockResolvedValueOnce({ status: 201, data: { collection: fresh } });
		const dialog = await openCreate();
		await type(textField(dialog), "   Week 4 quiz  ");
		await submitDialog(dialog);
		expect(axios.post.mock.calls[0]?.[1]).toEqual({ title: "Week 4 quiz" });
	});

	test("works from the empty state", async () => {
		const { axios } = await boot("/EducatorHome", { items: [] });
		axios.post.mockResolvedValueOnce({ status: 201, data: { collection: fresh } });
		const dialog = await openCreate();
		await type(textField(dialog), "Week 4 quiz");
		await submitDialog(dialog);
		expect(rowTitles()).toEqual(["Week 4 quiz"]);
		expect(document.body.textContent).not.toMatch(/no collections yet/i);
	});

	test.each([
		["empty", ""],
		["only spaces", "    "],
		["201 characters", "x".repeat(201)],
		// An <input> strips line breaks from its value itself, so use a control character it keeps.
		["a control character", "Week\u00074"],
		["a tab", "Week\t4"],
	])("refuses a title that is %s without sending a request, and stays open", async (_label, value) => {
		const { axios } = await boot("/EducatorHome");
		const dialog = await openCreate();
		await type(textField(dialog), value);
		await submitDialog(dialog);

		expect(axios.post).not.toHaveBeenCalled();
		expect(openDialogs()).toHaveLength(1);
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
	});

	test("accepts a 200-character title", async () => {
		const { axios } = await boot("/EducatorHome");
		const title = "y".repeat(200);
		axios.post.mockResolvedValueOnce({ status: 201, data: { collection: { ...fresh, title } } });
		const dialog = await openCreate();
		await type(textField(dialog), title);
		await submitDialog(dialog);
		expect(axios.post).toHaveBeenCalledWith(COLLECTIONS, { title }, expect.anything());
		expect(rowTitles()[0]).toBe(title);
	});

	test("shows a server error in the dialog, which stays open with the typed title intact", async () => {
		const { axios } = await boot("/EducatorHome");
		axios.post.mockRejectedValueOnce(httpError(500, { error: "The server could not save it." }, COLLECTIONS));

		const dialog = await openCreate();
		await type(textField(dialog), "Week 4 quiz");
		await submitDialog(dialog);

		expect(openDialogs()).toHaveLength(1);
		expect(textField(theDialog()).value).toBe("Week 4 quiz");
		const message = innermost("The server could not save it.");
		expect(message).not.toBeNull();
		expect(theDialog().contains(message)).toBe(true);
		expect(inLiveRegion(message, ["alert"])).toBe(true);
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);

		axios.post.mockResolvedValueOnce({ status: 201, data: { collection: fresh } });
		await submitDialog(theDialog());
		expect(axios.post).toHaveBeenCalledTimes(2);
		expect(axios.post.mock.calls[1][1]).toEqual({ title: "Week 4 quiz" });
		expect(rowTitles()[0]).toBe("Week 4 quiz");
	});

	test("a network failure also keeps the dialog open with the title and shows an alert", async () => {
		const { axios } = await boot("/EducatorHome");
		axios.post.mockRejectedValueOnce(networkError(COLLECTIONS));
		const dialog = await openCreate();
		await type(textField(dialog), "Week 4 quiz");
		await submitDialog(dialog);
		expect(textField(theDialog()).value).toBe("Week 4 quiz");
		expect(theDialog().querySelector("[role=alert]")?.textContent?.trim()).toBeTruthy();
	});
});

describe("AC15: renaming and deleting", () => {
	test("rename sends PATCH with the new title for the right id and the list shows it", async () => {
		const { axios } = await boot("/EducatorHome");
		const renamed = { ...week2, title: "Week 2 final", updatedAt: "2026-11-17T10:00:00.000Z" };
		axios.patch.mockResolvedValueOnce({ status: 200, data: { collection: renamed } });

		await press(/rename.*Week 2 quiz/i, rowFor("Week 2 quiz"));
		const dialog = theDialog();
		await type(textField(dialog), "Week 2 final");
		await submitDialog(dialog);

		expect(axios.patch).toHaveBeenCalledTimes(1);
		expect(axios.patch.mock.calls[0][0]).toBe(`${COLLECTIONS}/${week2.id}`);
		expect(axios.patch.mock.calls[0][1]).toEqual({ title: "Week 2 final" });
		expect(rowTitles()).toEqual(["Week 2 final", "Week 3 quiz"]);
		expect(openDialogs()).toHaveLength(0);
		expect(collectionGets(axios)).toBe(1);
	});

	test("rename refuses an empty title without a request", async () => {
		const { axios } = await boot("/EducatorHome");
		await press(/rename.*Week 2 quiz/i, rowFor("Week 2 quiz"));
		await type(textField(theDialog()), "  ");
		await submitDialog(theDialog());
		expect(axios.patch).not.toHaveBeenCalled();
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
	});

	test("delete asks for confirmation naming the collection, and sends DELETE only after it", async () => {
		const { axios } = await boot("/EducatorHome");
		axios.delete.mockResolvedValueOnce({ status: 204, data: "" });

		await press(/delete.*Week 3 quiz/i, rowFor("Week 3 quiz"));

		const dialog = theDialog();
		expect(dialog.textContent).toContain("Week 3 quiz");
		expect(axios.delete).not.toHaveBeenCalled();
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);

		await press(/^delete$/i, dialog);

		expect(axios.delete).toHaveBeenCalledTimes(1);
		expect(axios.delete.mock.calls[0][0]).toBe(`${COLLECTIONS}/${week3.id}`);
		expect(rowTitles()).toEqual(["Week 2 quiz"]);
		const announced = [...document.querySelectorAll("[role=status], [aria-live=polite]")].find((el) =>
			el.textContent?.includes("Week 3 quiz"),
		);
		expect(announced, "the deletion is announced in a status region").toBeDefined();
	});

	test("cancelling the confirmation sends nothing and keeps the row", async () => {
		const { axios } = await boot("/EducatorHome");
		await press(/delete.*Week 3 quiz/i, rowFor("Week 3 quiz"));
		await press(/cancel/i, theDialog());

		expect(axios.delete).not.toHaveBeenCalled();
		expect(openDialogs()).toHaveLength(0);
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
	});

	test("Escape dismisses the confirmation and sends nothing", async () => {
		const { axios } = await boot("/EducatorHome");
		await press(/delete.*Week 3 quiz/i, rowFor("Week 3 quiz"));
		theDialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();
		expect(axios.delete).not.toHaveBeenCalled();
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
	});

	test("a 409 keeps the row and shows the server's message in an alert", async () => {
		const { axios } = await boot("/EducatorHome");
		const message = "End the live session before deleting this collection.";
		axios.delete.mockRejectedValueOnce(httpError(409, { error: message }, `${COLLECTIONS}/${week3.id}`));

		await press(/delete.*Week 3 quiz/i, rowFor("Week 3 quiz"));
		await press(/^delete$/i, theDialog());

		expect(axios.delete).toHaveBeenCalledTimes(1);
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
		const shown = innermost(message);
		expect(shown).not.toBeNull();
		expect(inLiveRegion(shown, ["alert"])).toBe(true);
	});
});

describe("AC16: each collection links to its page, which shows its title or a not-found message", () => {
	test("every row links to /collections/<id>, and following it shows the title as the heading", async () => {
		const { axios, router } = await boot("/EducatorHome");

		for (const item of [week3, week2]) {
			const link = rowFor(item.title).querySelector("a");
			expect(link?.getAttribute("href")).toBe(`/collections/${item.id}`);
		}

		rowFor("Week 2 quiz").querySelector("a")?.click();
		await settle();

		expect(router.currentRoute.value.path).toBe(`/collections/${week2.id}`);
		expect(collectionGets(axios, `${COLLECTIONS}/${week2.id}`)).toBe(1);
		expect(h1s().map((h) => h.textContent?.trim())).toEqual(["Week 2 quiz"]);
	});

	test.each([
		["an unknown id", "0b6c1a52-8f0e-4f7a-9d55-3a1e2c4b5d6f"],
		["another instructor's id (the API answers 404)", "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"],
		["an id that is not a UUID", "not-a-uuid"],
	])("%s shows a not-found message with a way home", async (_label, id) => {
		const { router } = await boot(`/collections/${id}`);

		expect(document.body.textContent).toMatch(/not found/i);
		const home = controls().find((el) => el.getAttribute("href") === "/EducatorHome");
		expect(home, "a link back to the home page").toBeDefined();
		expect(document.body.textContent).not.toContain("Week 3 quiz");

		home?.click();
		await settle();
		expect(router.currentRoute.value.path).toBe("/EducatorHome");
		expect(rowTitles()).toEqual(["Week 3 quiz", "Week 2 quiz"]);
	});
});

describe("AC17: accessibility", () => {
	test.each([
		["home, populated", "/EducatorHome", {}],
		["home, empty", "/EducatorHome", { items: [] }],
		["home, load failed", "/EducatorHome", { listReply: async () => { throw httpError(500, { error: "Down." }, COLLECTIONS); } }],
		["collection page", `/collections/${week3.id}`, {}],
		["collection not found", "/collections/0b6c1a52-8f0e-4f7a-9d55-3a1e2c4b5d6f", {}],
	] as const)("exactly one h1: %s", async (_label, path, server) => {
		await boot(path, server as Partial<Server>);
		expect(h1s()).toHaveLength(1);
		expect(h1s()[0].textContent?.trim()).toBeTruthy();
	});

	test("the collections are items of a list element", async () => {
		await boot("/EducatorHome");
		expect(["UL", "OL"]).toContain(collectionList().tagName);
		expect(rows()).toHaveLength(2);
	});

	test("every row action is a keyboard-reachable button or link whose name includes the collection's title", async () => {
		await boot("/EducatorHome");
		for (const item of [week3, week2]) {
			const row = rowFor(item.title);
			const actions = controls(row);
			expect(actions.length).toBeGreaterThanOrEqual(3);
			for (const action of actions) {
				expect(accessibleName(action), action.outerHTML.slice(0, 120)).toContain(item.title);
				expect(action.tagName === "BUTTON" || (action.tagName === "A" && action.hasAttribute("href"))).toBe(true);
				expect(action.tabIndex).toBeGreaterThanOrEqual(0);
				expect((action as HTMLButtonElement).disabled ?? false).toBe(false);
			}
			expect(queryControl(new RegExp(`rename.*${item.title}`, "i"), row)).toBeDefined();
			expect(queryControl(new RegExp(`delete.*${item.title}`, "i"), row)).toBeDefined();
		}
		const pageButtons = controls().filter((el) => !el.closest("[role=dialog]"));
		for (const el of pageButtons) {
			expect(el.tagName === "BUTTON" || el.tagName === "A", el.outerHTML.slice(0, 120)).toBe(true);
			expect(accessibleName(el), el.outerHTML.slice(0, 120)).not.toBe("");
		}
	});

	test.each([
		["create", async () => openCreate()],
		["rename", async () => { await press(/rename.*Week 3 quiz/i, rowFor("Week 3 quiz")); return theDialog(); }],
		["delete", async () => { await press(/delete.*Week 3 quiz/i, rowFor("Week 3 quiz")); return theDialog(); }],
	])("the %s dialog is labelled, modal, and its inputs and buttons are named", async (label, open) => {
		await boot("/EducatorHome");
		const dialog = await open();

		const dialogName = dialog.getAttribute("aria-labelledby")
			? accessibleName(dialog)
			: dialog.getAttribute("aria-label") ?? "";
		expect(dialogName, "the dialog has aria-labelledby or aria-label").not.toBe("");
		if (label === "rename" || label === "delete") {
			expect(dialogName).toContain("Week 3 quiz");
		}
		expect(dialog.getAttribute("aria-modal")).toBe("true");
		for (const input of dialog.querySelectorAll<HTMLInputElement>("input:not([type=hidden])")) {
			expect(accessibleName(input), input.outerHTML).not.toBe("");
		}
		for (const button of controls(dialog)) {
			expect(button.tagName).toBe("BUTTON");
			expect(accessibleName(button)).not.toBe("");
		}
		expect(dialog.contains(document.activeElement), "focus moves into the dialog").toBe(true);
	});

	test("a refused title in the dialog says why", async () => {
		await boot("/EducatorHome");
		const dialog = await openCreate();
		await type(textField(dialog), "x".repeat(201));
		await submitDialog(dialog);
		expect(theDialog().textContent).toMatch(/200|too long|at most/i);
	});
});
