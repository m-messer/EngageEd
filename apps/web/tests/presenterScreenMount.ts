import type { PresenterScreen as PresenterScreenData } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import { createVuetify } from "vuetify";
import * as vuetifyComponents from "vuetify/components";
import * as directives from "vuetify/directives";
import PresenterScreen from "../src/components/presenter/PresenterScreen.vue";
import { accessibleName, settle } from "./questions";

// Mounting the projector's screen for the F19 review-finding specs, which
// import the component directly as it now exists.

let wrapper: VueWrapper | undefined;

export interface PresenterScreenProps {
	screen: PresenterScreenData
	reconnecting?: boolean
	notice?: string | null
}

/** Mounts the screen attached to the page, with a Vuetify of its own. */
export async function mountPresenterScreen(props: PresenterScreenProps): Promise<VueWrapper> {
	const vuetify = createVuetify({ components: vuetifyComponents, directives });
	wrapper = mount(PresenterScreen, { props: { reconnecting: false, ...props }, global: { plugins: [vuetify] }, attachTo: document.body });
	await settle();
	return wrapper;
}

export async function updatePresenterScreen(props: Partial<PresenterScreenProps>) {
	await wrapper!.setProps(props);
	await settle();
}

export function unmountPresenterScreen() {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
}

/** The page's text with its white space collapsed. */
export function presenterPageText(): string {
	const raw = document.body.textContent ?? "";
	return raw.split("\n").join(" ").split("\t").join(" ").split(" ").filter((part) => part !== "").join(" ");
}

/** The one button whose accessible name holds `words`, in any case. */
export function presenterButton(words: string): HTMLButtonElement {
	const found = [...document.querySelectorAll<HTMLButtonElement>("button")].filter((button) => accessibleName(button).toLowerCase().includes(words));
	if (found.length !== 1) {
		throw new Error(`Expected one button whose name holds "${words}", found ${found.length}.`);
	}
	return found[0];
}

export async function pressKey(key: string, options: KeyboardEventInit = {}) {
	document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
	await settle();
}

/** The theme the screen shows: that of its outermost themed element. */
export function presenterTheme(): string {
	const themed = document.body.querySelector(".v-theme--light, .v-theme--dark");
	if (!themed) {
		return "none";
	}
	return themed.classList.contains("v-theme--dark") ? "dark" : "light";
}

/** The text of the page's live regions, polite and status. */
export function liveRegionText(): string {
	return [...document.querySelectorAll("[aria-live], [role=\"status\"], [role=\"alert\"]")].map((region) => region.textContent ?? "").join(" ");
}
