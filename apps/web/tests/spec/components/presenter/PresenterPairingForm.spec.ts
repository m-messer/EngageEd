import { INVALID_PRESENTER_CODE } from "@engageed/shared";
import { flushPromises, mount } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import PresenterPairingForm from "../../../../src/components/presenter/PresenterPairingForm.vue";
import type { MockedAxios } from "../../../questionFixtures";
import { httpError } from "../../../utils";

const mockedAxios = axios as unknown as MockedAxios;
const vuetify = createVuetify({ components, directives });

global.ResizeObserver = require("resize-observer-polyfill");
beforeAll(() => {
	Object.defineProperty(window, "visualViewport", {
		value: { width: 360, height: 740, scale: 1, offsetLeft: 0, offsetTop: 0, pageTop: 0, pageLeft: 0, addEventListener: vi.fn(), removeEventListener: vi.fn() },
		writable: true,
	});
});

let wrapper: ReturnType<typeof mountForm> | undefined;

function mountForm() {
	return mount(PresenterPairingForm, { global: { plugins: [vuetify] }, attachTo: document.body });
}

async function submitCode(code: string) {
	wrapper = mountForm();
	await wrapper.get("input").setValue(code);
	await wrapper.get("form").trigger("submit");
	await flushPromises();
	await new Promise((resolve) => setTimeout(resolve, 0));
	await flushPromises();
}

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("PresenterPairingForm (F19)", () => {
	// The end-to-end spec finds the API's sentence by the page's one alert; Vuetify marks a field's details as an alert too.
	test("a refused code is the form's one alert: the field shows no details while it has no message", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: INVALID_PRESENTER_CODE }, "/api/presenters"));

		await submitCode("ZZZZ-ZZZZ");

		const alerts = [...document.querySelectorAll("[role=\"alert\"]")];
		expect(alerts.map((alert) => alert.textContent?.trim())).toEqual([INVALID_PRESENTER_CODE]);
	});

	test("emits paired once the API accepts the code, as the contract stores it", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 204, data: "" });

		await submitCode("k7p4-qxm2");

		expect(mockedAxios.post).toHaveBeenCalledWith("/api/presenters", { code: "K7P4QXM2" }, expect.anything());
		expect(wrapper!.emitted("paired")).toHaveLength(1);
	});
});
