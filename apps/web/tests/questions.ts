import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { RouterView } from "vue-router";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import router from "../src/router";

export * from "./questionFixtures";

// Fixtures and DOM helpers shared by the F5 question specs. Mount through
// `mountRoute`, which renders the real router's current route in a
// RouterView, so per-route guards (unsaved changes) run as in the app.

export const vuetify = createVuetify({ components, directives });

/** jsdom has no visualViewport; Vuetify's overlays (the dialogs) need one. */
export function stubVisualViewport() {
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
}

export async function settle(rounds = 6) {
	for (let i = 0; i < rounds; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

const Host = defineComponent({ name: "TestHost", render: () => h(RouterView) });

/** Navigates the real router to `path` and renders it. */
export async function mountRoute(path: string): Promise<VueWrapper> {
	await router.push(path);
	const wrapper = mount(Host, {
		global: { plugins: [vuetify, router] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
	const el = document.getElementById(id);
	if (!el) {
		throw new Error(`no #${id}`);
	}
	return el as T;
}

export async function click(target: string | HTMLElement) {
	(typeof target === "string" ? byId(target) : target).click();
	await settle();
}

/** Types into an input or textarea as a user would (sets the value and fires `input`). */
export async function type(target: string | HTMLElement, value: string) {
	const el = (typeof target === "string" ? byId(target) : target) as HTMLInputElement | HTMLTextAreaElement;
	el.value = value;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

/** The open dialog labelled by the element with this id, or null when it is closed. */
export function openDialog(headingId: string): HTMLElement | null {
	const dialog = document.querySelector<HTMLElement>(`[role="dialog"][aria-labelledby="${headingId}"]`);
	return dialog?.classList.contains("v-overlay--active") ? dialog : null;
}

/** The accessible name from aria-label, aria-labelledby or an associated label, as tests need it. */
export function accessibleName(el: Element): string {
	const label = el.getAttribute("aria-label");
	if (label) {
		return label.trim();
	}
	const labelledBy = el.getAttribute("aria-labelledby");
	if (labelledBy) {
		return labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim() ?? "").join(" ").trim();
	}
	if (el.id) {
		const forLabel = document.querySelector(`label[for="${el.id}"]`);
		if (forLabel) {
			return forLabel.textContent?.trim() ?? "";
		}
	}
	return el.textContent?.trim() ?? "";
}

/** The text of the elements an element's aria-describedby points to. */
export function description(el: Element): string {
	return (el.getAttribute("aria-describedby") ?? "")
		.split(/\s+/)
		.filter(Boolean)
		.map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
		.join(" ");
}

export { router };
