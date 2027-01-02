import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as vuetifyComponents from "vuetify/components";
import * as directives from "vuetify/directives";
import ProjectorDevices from "../../../../src/components/presenter/ProjectorDevices.vue";
import { PRESENTER_SESSION_ID } from "../../../presenterFixtures";
import { accessibleName, type MockedAxios, settle, stubVisualViewport } from "../../../questions";

/*
 * F19 review findings on the "Present on another device" dialog (ADR-017):
 * the sentence that a code has expired lands in a status region that was
 * there all along, so screen readers announce the change, and the code can
 * break between its two groups of four, at a size that suits a phone, rather
 * than overflowing a dialog 312px wide.
 */

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;
const NOW = Date.parse("2026-11-17T10:10:00.000Z");
const CODES_URL = `/api/sessions/${PRESENTER_SESSION_ID}/presenter-codes`;
const PRESENTERS_URL = `/api/sessions/${PRESENTER_SESSION_ID}/presenters`;

let wrapper: VueWrapper | undefined;

async function openDialog(expiresInSeconds: number) {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === PRESENTERS_URL) {
			return { status: 200, data: { count: 0 } };
		}
		throw new Error(`an unexpected read of ${url}`);
	});
	mockedAxios.post.mockImplementation(async (url: string) => {
		if (url === CODES_URL) {
			return { status: 201, data: { code: "K7P4QXM2", expiresAt: new Date(NOW + expiresInSeconds * 1000).toISOString() } };
		}
		throw new Error(`an unexpected post to ${url}`);
	});
	const vuetify = createVuetify({ components: vuetifyComponents, directives });
	wrapper = mount(ProjectorDevices, { props: { sessionId: PRESENTER_SESSION_ID }, global: { plugins: [vuetify] }, attachTo: document.body });
	await settle();
	const open = [...document.querySelectorAll<HTMLElement>("button")].find((button) => accessibleName(button) === "Present on another device");
	expect(open, "the pairing button is shown").toBeDefined();
	open!.click();
	await settle();
	const dialog = document.querySelector<HTMLElement>("[role=\"dialog\"].v-overlay--active");
	expect(dialog, "the dialog is open").not.toBeNull();
	return dialog!;
}

/** Lets the real clock run past the countdown's next tick. */
async function waitForTick() {
	await new Promise((resolve) => setTimeout(resolve, 1100));
	await settle();
}

beforeEach(() => {
	document.body.innerHTML = "";
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	vi.useRealTimers();
});

describe("Present on another device", () => {
	test("says a code has expired in a status region that was already there", async () => {
		const dialog = await openDialog(60);
		const regions = [...dialog.querySelectorAll<HTMLElement>("[role=\"status\"]")];
		expect(regions.length, "a status region is there while the code works").toBeGreaterThan(0);
		expect(regions.every((region) => !(region.textContent ?? "").toLowerCase().includes("expired"))).toBe(true);

		vi.setSystemTime(NOW + 61_000);
		await waitForTick();

		const announcing = regions.filter((region) => region.isConnected && (region.textContent ?? "").includes("This code has expired."));
		expect(announcing, "the same region now says the code has expired").toHaveLength(1);
	});

	test("the code breaks only between its two groups of four, at a smaller size on a phone", async () => {
		const dialog = await openDialog(60);
		const code = dialog.querySelector<HTMLElement>("#presenter-code");
		expect(code, "the code is shown").not.toBeNull();

		expect(code!.textContent?.trim()).toBe("K7P4-QXM2");
		expect(code!.classList.contains("text-no-wrap"), "the whole code is not kept on one line").toBe(false);
		const groups = [...code!.querySelectorAll<HTMLElement>(".text-no-wrap")].map((group) => group.textContent);
		expect(groups).toEqual(["K7P4-", "QXM2"]);
		expect(code!.classList.contains("text-h4"), "a phone's size").toBe(true);
		expect(code!.classList.contains("text-sm-h3"), "the larger size from the small breakpoint up").toBe(true);
	});
});
