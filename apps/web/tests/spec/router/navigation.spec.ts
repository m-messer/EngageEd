import type { VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h, onMounted, ref } from "vue";
import { bootApp, settle, stubVisualViewport } from "../../boot";
import { instructor } from "../../utils";
import { pageTitle } from "../../../src/router/navigation";

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const week3 = {
	id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	title: "Week 3 quiz",
	createdAt: "2026-11-01T09:00:00.000Z",
	updatedAt: "2026-11-10T09:00:00.000Z",
};
const missingId = "0b6c1a52-8f0e-4f7a-9d55-3a1e2c4b5d6f";

let wrapper: VueWrapper | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	document.title = "";
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

function h1(): HTMLElement {
	const el = document.querySelector<HTMLElement>("h1");
	if (!el) {
		throw new Error("no h1");
	}
	return el;
}

function linkTo(href: string): HTMLAnchorElement {
	const link = document.querySelector<HTMLAnchorElement>(`a[href="${href}"]`);
	if (!link) {
		throw new Error(`no link to ${href}`);
	}
	return link;
}

describe("page titles", () => {
	test("pageTitle appends the product name", () => {
		expect(pageTitle("Sign in")).toBe("Sign in – EngageEd");
		expect(pageTitle()).toBe("EngageEd");
	});

	test("the sign-in page", async () => {
		({ wrapper } = await bootApp("/", { signedIn: false, collections: [] }));
		expect(document.title).toBe("Sign in – EngageEd");
	});

	test("a signed-out visitor sent from /EducatorHome to sign in sees the sign-in title", async () => {
		({ wrapper } = await bootApp("/EducatorHome", { signedIn: false, collections: [] }));
		expect(document.title).toBe("Sign in – EngageEd");
	});

	test("the home page", async () => {
		({ wrapper } = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] }));
		expect(document.title).toBe("Your collections – EngageEd");
	});

	test("a collection, then a missing one", async () => {
		const app = await bootApp(`/collections/${week3.id}`, { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;
		expect(document.title).toBe("Week 3 quiz – EngageEd");

		await app.router.push(`/collections/${missingId}`);
		await settle();
		expect(document.title).toBe("Collection not found – EngageEd");

		await app.router.push("/EducatorHome");
		await settle();
		expect(document.title).toBe("Your collections – EngageEd");
	});
});

describe("focus on route change", () => {
	test("the first load leaves focus where the browser put it", async () => {
		({ wrapper } = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] }));
		expect(document.activeElement).toBe(document.body);
	});

	test("following a collection link focuses the new page's h1, and so does going back", async () => {
		const app = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;

		const link = linkTo(`/collections/${week3.id}`);
		link.focus();
		link.click();
		await settle();

		expect(app.router.currentRoute.value.path).toBe(`/collections/${week3.id}`);
		expect(document.activeElement).toBe(h1());
		expect(h1().textContent?.trim()).toBe("Week 3 quiz");
		expect(h1().getAttribute("tabindex")).toBe("-1");

		const back = linkTo("/EducatorHome");
		back.focus();
		back.click();
		await settle();

		expect(app.router.currentRoute.value.path).toBe("/EducatorHome");
		expect(document.activeElement).toBe(h1());
		expect(h1().textContent?.trim()).toBe("Educator Home");
	});

	test("returning from single sign-on is a fresh page load: the requested page's title, focus left to the browser", async () => {
		const signedOut = await bootApp("/EducatorHome", { signedIn: false, collections: [week3] });
		expect(signedOut.router.currentRoute.value.path).toBe("/");
		const link = document.querySelector<HTMLAnchorElement>("a[href^='/api/auth/login']");
		expect(new URL(link!.href, "http://localhost").searchParams.get("returnTo")).toBe("/EducatorHome");
		signedOut.wrapper.unmount();
		document.body.innerHTML = "";

		// The provider sends the browser back to returnTo, which loads the app again.
		const app = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;
		await settle();

		expect(app.router.currentRoute.value.path).toBe("/EducatorHome");
		expect(document.title).toBe("Your collections – EngageEd");
		// A first load never moves focus; the browser announces the new page.
		expect(document.activeElement).toBe(document.body);
	});

	test("logging out focuses the sign-in page's h1", async () => {
		const app = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;
		app.axios.post.mockResolvedValueOnce({ status: 204, data: "" });

		const logout = document.getElementById("logout-btn") as HTMLButtonElement;
		logout.focus();
		logout.click();
		await vi.waitFor(() => expect(app.router.currentRoute.value.path).toBe("/"), { timeout: 10_000 });
		await settle();

		expect(document.title).toBe("Sign in – EngageEd");
		expect(document.activeElement).toBe(h1());
	});

	test("a page that sets focus itself keeps it", async () => {
		const app = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;
		const SelfFocusing = defineComponent({
			setup() {
				const input = ref<HTMLInputElement>();
				onMounted(() => input.value?.focus());
				return () => h("div", [h("h1", "Self-focusing page"), h("input", { id: "own-focus", ref: input, "aria-label": "Own" })]);
			},
		});
		app.router.addRoute({ path: "/self-focusing", component: SelfFocusing });

		await app.router.push("/self-focusing");
		await settle();

		expect(document.activeElement?.id).toBe("own-focus");
	});

	test("a change of query only does not move focus", async () => {
		const app = await bootApp("/EducatorHome", { signedIn: true, collections: [week3] });
		wrapper = app.wrapper;
		const create = document.getElementById("create-collection-btn") as HTMLButtonElement;
		create.focus();

		await app.router.push("/EducatorHome?tab=x");
		await settle();

		expect(document.activeElement).toBe(create);
	});
});
