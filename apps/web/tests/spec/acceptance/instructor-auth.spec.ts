import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SIGN_IN_ERROR_MESSAGES, signInErrorSchema } from "@engageed/shared";
import { httpError, instructor } from "../../utils";

// Acceptance tests for F3 "Instructor sign-in" (web), written from the
// acceptance criteria. Instructors sign in only through single sign-on: the
// page offers one link to `/api/auth/login`, the browser leaves the app for the
// identity provider, and comes back with a session cookie (or with
// `/?signInError=<code>`). Each test boots the whole app (App.vue, the real
// router with its guard, the real store and components) on fresh modules,
// with only axios mocked, and drives it the way a visitor would. A return from
// the identity provider is a fresh page load, so it is a fresh boot.

global.ResizeObserver = require("resize-observer-polyfill");
// jsdom has no visualViewport; Vuetify's overlays need one.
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

function signInLink(): HTMLAnchorElement {
	const links = [...document.querySelectorAll<HTMLAnchorElement>("a[href^='/api/auth/login']")];
	expect(links, "exactly one sign-in link").toHaveLength(1);
	return links[0];
}

function returnToOf(link: HTMLAnchorElement): string | null {
	return new URL(link.getAttribute("href") ?? "", "https://engageed.example").searchParams.get("returnTo");
}

beforeEach(() => {
	document.body.innerHTML = "";
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("AC14: guarded home page and signing in", () => {
	test("a signed-out visitor who opens /EducatorHome ends up on / with returnTo", async () => {
		const { router } = await boot("/EducatorHome", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(router.currentRoute.value.path).toBe("/");
		expect(router.currentRoute.value.query.returnTo).toBe("/EducatorHome");
		expect(document.body.textContent).not.toContain("Educator Home");
	});

	test("the sign-in link sends the browser to single sign-on, returning to the attempted page", async () => {
		const { axios } = await boot("/EducatorHome?tab=sessions", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		const link = signInLink();
		expect(new URL(link.href).pathname).toBe("/api/auth/login");
		expect(returnToOf(link)).toBe("/EducatorHome?tab=sessions");
		// Nothing is posted: signing in is a navigation, not an XHR.
		expect(axios.post).not.toHaveBeenCalled();
	});

	test("opening / directly returns to /EducatorHome after sign-in", async () => {
		await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(returnToOf(signInLink())).toBe("/EducatorHome");
	});

	test("a crafted off-site returnTo is not passed on", async () => {
		await boot("/?returnTo=%2F%2Fevil.example", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(returnToOf(signInLink())).toBe("/EducatorHome");
	});

	test("back from the identity provider, signed in, they see /EducatorHome and their display name", async () => {
		const { router } = await boot("/EducatorHome", (axios) => axios.get.mockResolvedValue({ status: 200, data: { user: instructor } }));

		expect(router.currentRoute.value.path).toBe("/EducatorHome");
		await vi.waitFor(() => expect(document.body.textContent).toContain(instructor.displayName));
	});

	test("the page offers no password, email or register form", async () => {
		await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(document.querySelectorAll("input, form")).toHaveLength(0);
		expect(document.body.textContent).not.toMatch(/regist/i);
	});
});

describe("AC15: a failed sign-in", () => {
	test.each(signInErrorSchema.options)(
		"/?signInError=%s shows its message in an announced, focused element, with the link to try again",
		async (code) => {
			const message = SIGN_IN_ERROR_MESSAGES[code];
			const { router } = await boot(`/?signInError=${code}`, (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

			const shown = elementContaining(message);
			expect(shown, "message on the page").not.toBeNull();
			expect(isAnnounced(shown), "message is in a role=alert/status or aria-live region").toBe(true);
			expect(shown?.closest("[role=alert]")?.contains(document.activeElement)).toBe(true);
			expect(router.currentRoute.value.path).toBe("/");
			expect(signInLink()).toBeTruthy();
		},
	);

	test("a failure that carries returnTo keeps it on the link to try again, and leaves it in the address", async () => {
		const { router } = await boot("/?signInError=cancelled&returnTo=%2FEducatorHome%3Ftab%3Dsessions", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(document.body.textContent).toContain(SIGN_IN_ERROR_MESSAGES.cancelled);
		expect(returnToOf(signInLink())).toBe("/EducatorHome?tab=sessions");
		expect(router.currentRoute.value.query).toEqual({ returnTo: "/EducatorHome?tab=sessions" });
	});

	test("without a failure nothing on the page takes focus", async () => {
		await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(document.activeElement).toBe(document.body);
	});

	test("an unknown code shows no message and echoes nothing", async () => {
		await boot("/?signInError=Your%20account%20is%20locked", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(document.body.textContent).not.toContain("locked");
		expect(document.querySelector("[role=alert]")).toBeNull();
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

describe("AC19: sign-in accessibility", () => {
	test("the sign-in link is a named, keyboard-operable link", async () => {
		await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));
		const link = signInLink();

		expect(link.tagName).toBe("A");
		expect(link.textContent?.trim()).toBe("Sign in with your institution account");
		expect(link.getAttribute("tabindex")).not.toBe("-1");
		expect(link.getAttribute("aria-hidden")).not.toBe("true");
		expect(link.getAttribute("aria-disabled")).not.toBe("true");

		link.focus();
		expect(document.activeElement).toBe(link);
	});

	test("the page has a level-one heading", async () => {
		await boot("/", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(document.querySelector("h1")?.textContent?.trim()).toBeTruthy();
	});
});

describe("AC20: the sign-in link and error messages resist crafted URLs", () => {
	test("the attempted page is percent-encoded into one returnTo parameter, whatever its query holds", async () => {
		await boot("/EducatorHome?tab=a&returnTo=%2F%2Fevil.example&note=b%26c", (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		const link = signInLink();
		const href = link.getAttribute("href") ?? "";
		expect(href).toMatch(/^\/api\/auth\/login\?returnTo=[^&#]+$/);
		const params = new URL(href, "https://engageed.example").searchParams;
		expect([...params.keys()]).toEqual(["returnTo"]);
		const returnTo = params.get("returnTo") ?? "";
		expect(returnTo.startsWith("/EducatorHome?")).toBe(true);
		// The nested values survive the round trip unchanged.
		const nested = new URL(returnTo, "https://engageed.example").searchParams;
		expect(nested.get("tab")).toBe("a");
		expect(nested.get("note")).toBe("b&c");
	});

	test.each(["https://evil.example/", "/\\evil.example", "javascript:alert(1)", "/\t/evil.example", "EducatorHome"])(
		"returnTo=%j on the sign-in page becomes /EducatorHome",
		async (returnTo) => {
			await boot(`/?returnTo=${encodeURIComponent(returnTo)}`, (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

			expect(returnToOf(signInLink())).toBe("/EducatorHome");
		},
	);

	test.each(Object.entries(SIGN_IN_ERROR_MESSAGES))("signInError=%s is shown in exactly one role=alert", async (code, message) => {
		await boot(`/?signInError=${code}`, (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		const alerts = [...document.querySelectorAll("[role=alert]")];
		expect(alerts).toHaveLength(1);
		expect(alerts[0].textContent).toContain(message);
		// The message is text, not only a colour.
		expect(alerts[0].textContent?.trim().length).toBeGreaterThan(0);
	});

	test.each([
		"toString",
		"__proto__",
		"constructor",
		"hasOwnProperty",
		"CANCELLED",
		"cancelled%20",
		"%3Cb%3Ecancelled%3C%2Fb%3E",
		"cancelled&signInError=failed",
		"",
	])("signInError=%s shows nothing", async (raw) => {
		await boot(`/?signInError=${raw}`, (axios) => axios.get.mockRejectedValue(SIGNED_OUT()));

		expect(document.querySelector("[role=alert]")).toBeNull();
		for (const message of Object.values(SIGN_IN_ERROR_MESSAGES)) {
			expect(document.body.textContent).not.toContain(message);
		}
		expect(document.body.textContent).not.toMatch(/function|\[object/);
		expect(signInLink()).toBeTruthy();
	});
});
