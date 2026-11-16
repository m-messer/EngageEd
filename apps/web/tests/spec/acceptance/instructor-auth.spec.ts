import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { httpError, instructor } from "../../utils";

// Acceptance tests for F3 "Instructor sign-in" (web), written from the
// acceptance criteria. Each test boots the whole app (App.vue, the real
// router with its guard, the real store and forms) on fresh modules, with
// only axios mocked, and drives it the way a visitor would.

global.ResizeObserver = require("resize-observer-polyfill");
// jsdom has no visualViewport; Vuetify's overlays (the snackbar) need one.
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

const SIGNED_OUT = () => httpError(401, { error: "Not signed in." }, "/api/auth/me");

let wrapper: VueWrapper | undefined;

async function boot(path: string, setupAxios: (axios: { get: Mocked, post: Mocked }) => void) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as { get: Mocked, post: Mocked };
	setupAxios(axios);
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
	return { axios, router, wrapper };
}

async function settle() {
	for (let i = 0; i < 5; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

function input(id: string): HTMLInputElement {
	const el = document.getElementById(id);
	if (!(el instanceof HTMLInputElement)) {
		throw new Error(`no input #${id} in ${document.body.innerHTML.slice(0, 500)}`);
	}
	return el;
}

async function type(id: string, value: string) {
	const el = input(id);
	el.value = value;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	await flushPromises();
}

function submitButton(): HTMLButtonElement {
	const buttons = [...document.querySelectorAll<HTMLButtonElement>("form button[type=submit]")];
	expect(buttons, "exactly one submit button in the visible form").toHaveLength(1);
	return buttons[0];
}

/** Submits as a user would: a native click on the form's submit button. */
async function submit() {
	submitButton().click();
	await settle();
}

function buttonByText(text: string): HTMLButtonElement {
	const found = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
	if (!found) {
		throw new Error(`no button "${text}"`);
	}
	return found;
}

function isAnnounced(el: Element | null): boolean {
	for (let node = el; node; node = node.parentElement) {
		const role = node.getAttribute("role");
		const live = node.getAttribute("aria-live");
		if (role === "alert" || role === "status" || live === "assertive" || live === "polite") {
			return true;
		}
	}
	return false;
}

function elementContaining(text: string): Element | null {
	const all = [...document.body.querySelectorAll("*")].filter((el) => el.textContent?.includes(text));
	// The innermost element that contains the text.
	return all.find((el) => ![...el.children].some((child) => child.textContent?.includes(text))) ?? null;
}

function accessibleName(el: HTMLElement): string {
	const labelledBy = el.getAttribute("aria-labelledby");
	if (labelledBy) {
		const text = labelledBy
			.split(/\s+/)
			.map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
			.join(" ")
			.trim();
		if (text) return text;
	}
	const ariaLabel = el.getAttribute("aria-label")?.trim();
	if (ariaLabel) return ariaLabel;
	if (el.id) {
		const label = [...document.querySelectorAll("label")]
			.filter((l) => l.htmlFor === el.id)
			.map((l) => l.textContent?.trim() ?? "")
			.find(Boolean);
		if (label) return label;
	}
	const wrapping = el.closest("label")?.textContent?.trim();
	return wrapping ?? "";
}

async function openRegister() {
	buttonByText("Register").click();
	await settle();
	expect(document.getElementById("display-name")).not.toBeNull();
}

const VALID = {
	displayName: "Ada Lovelace",
	email: "ada@example.org",
	password: "Correct-h0rse!",
};

async function fillRegister(values: Partial<{ displayName: string, email: string, confirmEmail: string, password: string, confirmPassword: string }> = {}) {
	const v = {
		displayName: VALID.displayName,
		email: VALID.email,
		confirmEmail: values.email ?? VALID.email,
		password: VALID.password,
		confirmPassword: values.password ?? VALID.password,
		...values,
	};
	await type("display-name", v.displayName);
	await type("email", v.email);
	await type("confirm-email", v.confirmEmail);
	await type("password", v.password);
	await type("confirm-password", v.confirmPassword);
}

beforeEach(() => {
	document.body.innerHTML = "";
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("AC14: guarded home page and successful login", () => {
	test("a signed-out visitor who opens /EducatorHome ends up on /", async () => {
		const { router } = await boot("/EducatorHome", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(router.currentRoute.value.path).toBe("/");
		expect(document.body.textContent).not.toContain("Educator Home");
		expect(document.getElementById("login-submit") ?? submitButton()).toBeTruthy();
	});

	test("after logging in they land on /EducatorHome and see their display name", async () => {
		const { axios, router } = await boot("/EducatorHome", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 200, data: { user: instructor } });

		await type("email", instructor.email);
		await type("password", "Correct-h0rse!");
		await submit();

		expect(axios.post).toHaveBeenCalledTimes(1);
		expect(axios.post.mock.calls[0][0]).toBe("/api/auth/login");
		expect(axios.post.mock.calls[0][1]).toEqual({ email: instructor.email, password: "Correct-h0rse!" });
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe("/EducatorHome"));
		await settle();
		expect(document.body.textContent).toContain(instructor.displayName);
	});

	test("logging in from / (no redirect) also lands on /EducatorHome", async () => {
		const { axios, router } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 200, data: { user: instructor } });

		await type("email", instructor.email);
		await type("password", "Correct-h0rse!");
		await submit();

		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe("/EducatorHome"));
		await settle();
		expect(document.body.textContent).toContain(instructor.displayName);
	});
});

describe("AC15: a wrong password", () => {
	test("shows the server's message in an announced element and keeps the visitor on the form with their email", async () => {
		const serverMessage = "The server says these credentials are wrong.";
		const { axios, router } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockRejectedValueOnce(httpError(401, { error: serverMessage }, "/api/auth/login"));

		await type("email", "k1234567@kcl.ac.uk");
		await type("password", "Wrong-h0rse!");
		await submit();

		const message = elementContaining(serverMessage);
		expect(message, "server message on the page").not.toBeNull();
		expect(isAnnounced(message), "message is in a role=alert/status or aria-live region").toBe(true);
		expect(router.currentRoute.value.path).toBe("/");
		expect(input("email").value).toBe("k1234567@kcl.ac.uk");
		expect(input("password").type).toBe("password");
		expect(submitButton().textContent?.trim()).toBe("Login");
	});
});

describe("AC16: registering", () => {
	test("sends exactly { email, displayName, password } as JSON to /api/auth/register", async () => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 201, data: { user: { ...instructor, email: VALID.email, displayName: VALID.displayName } } });
		await openRegister();

		await fillRegister();
		await submit();

		expect(axios.post).toHaveBeenCalledTimes(1);
		const [url, body, config] = axios.post.mock.calls[0];
		expect(url).toBe("/api/auth/register");
		expect(body).toEqual({ email: VALID.email, displayName: VALID.displayName, password: VALID.password });
		expect(Object.keys(body).sort()).toEqual(["displayName", "email", "password"]);
		// Sent as JSON: a plain object (axios serialises it as JSON), with a JSON Content-Type.
		expect(body).not.toBeInstanceOf(FormData);
		expect(body).not.toBeInstanceOf(URLSearchParams);
		expect(typeof body).toBe("object");
		const headers = Object.fromEntries(Object.entries(config?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
		expect(String(headers["content-type"])).toMatch(/^application\/json/);
		expect((axios as unknown as { postForm: Mocked }).postForm).not.toHaveBeenCalled();
	});

	test("on success shows the login form with a confirmation", async () => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 201, data: { user: { ...instructor, email: VALID.email, displayName: VALID.displayName } } });
		await openRegister();

		await fillRegister();
		await submit();

		expect(document.getElementById("display-name")).toBeNull();
		expect(submitButton().textContent?.trim()).toBe("Login");
		expect(input("password").getAttribute("autocomplete")).toBe("current-password");
		await vi.waitFor(() => expect(document.body.textContent).toMatch(/registered/i));
	});

	test("on 409 shows the server's message and stays on the register form", async () => {
		const serverMessage = "That address belongs to someone already.";
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockRejectedValueOnce(httpError(409, { error: serverMessage }, "/api/auth/register"));
		await openRegister();

		await fillRegister();
		await submit();

		await vi.waitFor(() => expect(document.body.textContent).toContain(serverMessage));
		expect(document.getElementById("display-name")).not.toBeNull();
		expect(input("email").value).toBe(VALID.email);
	});
});

describe("AC17: client-side validation", () => {
	const refused: Array<[string, Parameters<typeof fillRegister>[0]]> = [
		["a malformed email", { email: "ada.example.org", confirmEmail: "ada.example.org" }],
		["an email with no domain", { email: "ada@", confirmEmail: "ada@" }],
		["passwords that do not match", { password: "Correct-h0rse!", confirmPassword: "Correct-h0rse?" }],
		["emails that do not match", { email: "ada@example.org", confirmEmail: "ada@example.com" }],
		["a password that is too short", { password: "Aa1!aaa", confirmPassword: "Aa1!aaa" }],
		["a password without a symbol", { password: "CorrectH0rse", confirmPassword: "CorrectH0rse" }],
		["a password without a digit", { password: "Correct-horse", confirmPassword: "Correct-horse" }],
		["a password without an upper-case letter", { password: "correct-h0rse", confirmPassword: "correct-h0rse" }],
		["a password without a lower-case letter", { password: "CORRECT-H0RSE", confirmPassword: "CORRECT-H0RSE" }],
		["a password over 128 characters", { password: `Aa1!${"x".repeat(125)}`, confirmPassword: `Aa1!${"x".repeat(125)}` }],
		["an empty name", { displayName: "" }],
		["a whitespace-only name", { displayName: "   " }],
		["an 81-character name", { displayName: "n".repeat(81) }],
	];

	test.each(refused)("register refuses %s without calling the API", async (_label, values) => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		await openRegister();

		await fillRegister(values);
		await submit();

		expect(axios.post).not.toHaveBeenCalled();
		expect(document.getElementById("display-name")).not.toBeNull();
	});

	test("register accepts k1234567+test@kcl.ac.uk and a 20-character valid password", async () => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 201, data: { user: { ...instructor, email: "k1234567+test@kcl.ac.uk" } } });
		await openRegister();
		const password = "Abcdefgh1!Abcdefgh1!";
		expect(password).toHaveLength(20);

		await fillRegister({ email: "k1234567+test@kcl.ac.uk", password });
		await submit();

		expect(axios.post).toHaveBeenCalledTimes(1);
		expect(axios.post.mock.calls[0][1]).toEqual({ email: "k1234567+test@kcl.ac.uk", displayName: VALID.displayName, password });
	});

	test("register treats confirm-email case and spacing as a match", async () => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 201, data: { user: instructor } });
		await openRegister();

		await fillRegister({ email: "ada@example.org", confirmEmail: " ADA@example.org " });
		await submit();

		expect(axios.post).toHaveBeenCalledTimes(1);
	});

	test.each([
		["a malformed email", "not-an-email", "Correct-h0rse!"],
		["an empty password", "ada@example.org", ""],
	])("login refuses %s without calling the API", async (_label, email, password) => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		await type("email", email);
		await type("password", password);
		await submit();
		expect(axios.post).not.toHaveBeenCalled();
	});

	test("login accepts k1234567+test@kcl.ac.uk", async () => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 200, data: { user: instructor } });
		await type("email", "k1234567+test@kcl.ac.uk");
		await type("password", "Abcdefgh1!Abcdefgh1!");
		await submit();
		expect(axios.post).toHaveBeenCalledTimes(1);
	});
});

describe("AC18: logging out", () => {
	test("calls the API, returns to /, and /EducatorHome is guarded again", async () => {
		const { axios, router } = await boot("/EducatorHome", (axios) => {
			axios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });
			axios.get.mockRejectedValue(SIGNED_OUT());
		});
		expect(router.currentRoute.value.path).toBe("/EducatorHome");
		await vi.waitFor(() => expect(document.body.textContent).toContain(instructor.displayName));
		axios.post.mockResolvedValueOnce({ status: 204, data: "" });

		buttonByText("Log out").click();
		await settle();

		expect(axios.post).toHaveBeenCalledTimes(1);
		expect(axios.post.mock.calls[0][0]).toBe("/api/auth/logout");
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe("/"));
		await settle();
		expect(document.body.textContent).not.toContain(instructor.displayName);

		await router.push("/EducatorHome");
		await settle();
		expect(router.currentRoute.value.path).toBe("/");
		expect(document.body.textContent).not.toContain("Educator Home");
	});

	test("browser back after logout does not show the home page again", async () => {
		const { axios, router } = await boot("/EducatorHome", (axios) => {
			axios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });
			axios.get.mockRejectedValue(SIGNED_OUT());
		});
		axios.post.mockResolvedValueOnce({ status: 204, data: "" });
		await settle();

		buttonByText("Log out").click();
		await settle();
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe("/"));

		router.back();
		await settle();
		expect(router.currentRoute.value.path).not.toBe("/EducatorHome");
	});
});

describe("AC19: form accessibility", () => {
	function checkInputs(expected: Record<string, { type: string, autocomplete: string }>) {
		const inputs = [...document.querySelectorAll<HTMLInputElement>("form input")].filter(
			(el) => el.type !== "hidden",
		);
		expect(inputs.length).toBe(Object.keys(expected).length);
		for (const el of inputs) {
			expect(accessibleName(el), `accessible name of #${el.id}`).not.toBe("");
			const want = expected[el.id];
			expect(want, `unexpected input #${el.id}`).toBeDefined();
			expect(el.type, `type of #${el.id}`).toBe(want.type);
			expect(el.getAttribute("autocomplete"), `autocomplete of #${el.id}`).toBe(want.autocomplete);
		}
		const ids = inputs.map((el) => el.id);
		expect(new Set(ids).size).toBe(ids.length);
	}

	function checkSubmit(text: string) {
		const button = submitButton();
		expect(button.tagName).toBe("BUTTON");
		expect(button.getAttribute("type")).toBe("submit");
		expect(button.disabled).toBe(false);
		expect(button.getAttribute("tabindex")).not.toBe("-1");
		expect(button.getAttribute("aria-hidden")).not.toBe("true");
		expect(button.closest("form")).not.toBeNull();
		expect(accessibleName(button) || button.textContent?.trim()).toBe(text);
	}

	test("login form", async () => {
		await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		checkInputs({
			email: { type: "email", autocomplete: "email" },
			password: { type: "password", autocomplete: "current-password" },
		});
		checkSubmit("Login");
	});

	test("register form", async () => {
		await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		await openRegister();
		checkInputs({
			"display-name": { type: "text", autocomplete: "name" },
			"email": { type: "email", autocomplete: "email" },
			"confirm-email": { type: "email", autocomplete: "email" },
			"password": { type: "password", autocomplete: "new-password" },
			"confirm-password": { type: "password", autocomplete: "new-password" },
		});
		checkSubmit("Register");
	});

	test("the login submit button submits the form natively (Enter or activation)", async () => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 200, data: { user: instructor } });
		await type("email", instructor.email);
		await type("password", "Correct-h0rse!");

		// requestSubmit is what the browser does for Enter in a field and for a
		// keyboard-activated submit button; it only works with a real submitter.
		const form = submitButton().form as HTMLFormElement;
		form.requestSubmit(submitButton());
		await settle();

		expect(axios.post).toHaveBeenCalledTimes(1);
	});

	test("the register submit button submits the form natively", async () => {
		const { axios } = await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		axios.post.mockResolvedValueOnce({ status: 201, data: { user: instructor } });
		await openRegister();
		await fillRegister();

		const form = submitButton().form as HTMLFormElement;
		form.requestSubmit(submitButton());
		await settle();

		expect(axios.post).toHaveBeenCalledTimes(1);
	});
});
