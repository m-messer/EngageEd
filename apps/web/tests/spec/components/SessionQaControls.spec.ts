import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import SessionQaControls from "../../../src/components/SessionQaControls.vue";
import { accessibleName, description, type MockedAxios, settle, vuetify } from "../../questions";
import { httpError } from "../../utils";

// Component tests for the instructor's Q&A settings (F18) beyond the
// acceptance spec: what the limit falls back to when a save fails, and a
// limit set elsewhere while one is being typed. axios is the global mock
// from vitest.setup.ts.

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as MockedAxios;

const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";

let wrapper: VueWrapper | undefined;

function mountControls(settings = { enabled: true, perMinute: 5 }, extra: Record<string, unknown> = {}) {
	wrapper = mount(SessionQaControls, {
		props: { sessionId: SESSION_ID, settings, disabled: false, ...extra },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	return wrapper;
}

const limitField = () => [...document.querySelectorAll("input")].find((input) => accessibleName(input) === "Questions a minute per student")!;
const alertText = () => [...document.querySelectorAll("[role=alert]")].map((element) => element.textContent?.trim() ?? "").join(" ");

function typeLimit(value: string) {
	const field = limitField();
	field.focus();
	field.value = value;
	field.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
	document.body.innerHTML = "";
	mockedAxios.put.mockReset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("SessionQaControls", () => {
	test("a limit whose save fails goes back to the saved one, says why, and can be sent again", async () => {
		mountControls();
		mockedAxios.put.mockRejectedValueOnce(httpError(503, { error: "Service temporarily unavailable." }));

		typeLimit("12");
		limitField().blur();
		await settle();

		expect(alertText()).toContain("Service temporarily unavailable.");
		expect(limitField().value).toBe("5");

		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: {} });
		typeLimit("12");
		limitField().blur();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledTimes(2);
	});

	test("a limit set elsewhere waits while one is being typed, and the typed one is still saved", async () => {
		mountControls();

		typeLimit("9");
		await wrapper!.setProps({ settings: { enabled: true, perMinute: 7 } });
		expect(limitField().value).toBe("9");

		limitField().blur();
		await settle();

		expect(mockedAxios.put.mock.calls.map(([, body]) => body)).toStrictEqual([{ enabled: true, perMinute: 9 }]);
	});

	// F18b: a new prop, `slotOnScreen: boolean`, which the page sets while a
	// Q&A slot is on screen in a live session.
	describe("while a slot is on screen (F18b)", () => {
		const NOTE = "Q&A is open for the slot on screen. Questions asked now belong to it.";
		const qaSwitch = () => [...document.querySelectorAll("input")].find((input) => accessibleName(input) === "Let students ask questions")!;

		test("the switch is disabled and described by the note, and the limit stays editable", () => {
			mountControls({ enabled: true, perMinute: 5 }, { slotOnScreen: true });

			expect(qaSwitch().disabled).toBe(true);
			expect(description(qaSwitch()).split(" ").filter((word) => word !== "").join(" ")).toBe(NOTE);
			expect(limitField().disabled).toBe(false);
		});

		test("the limit saves with the switch as saved", async () => {
			mountControls({ enabled: true, perMinute: 5 }, { slotOnScreen: true });
			mockedAxios.put.mockResolvedValueOnce({ status: 200, data: {} });

			typeLimit("9");
			limitField().blur();
			await settle();

			expect(mockedAxios.put.mock.calls.map(([, body]) => body)).toStrictEqual([{ enabled: true, perMinute: 9 }]);
		});

		test("without a slot the switch is enabled and there is no note", () => {
			mountControls({ enabled: true, perMinute: 5 }, { slotOnScreen: false });

			expect(qaSwitch().disabled).toBe(false);
			expect(description(qaSwitch())).not.toContain(NOTE);
			expect(document.body.textContent).not.toContain(NOTE);
		});

		test("when the slot goes the switch is enabled again, as saved, and the note goes", async () => {
			mountControls({ enabled: true, perMinute: 5 }, { slotOnScreen: true });

			await wrapper!.setProps({ slotOnScreen: false });

			expect(qaSwitch().disabled).toBe(false);
			expect(qaSwitch().checked).toBe(true);
			expect(document.body.textContent).not.toContain(NOTE);
		});

		test("an ended session keeps both disabled whatever the slot", () => {
			mountControls({ enabled: true, perMinute: 5 }, { slotOnScreen: false, disabled: true });

			expect(qaSwitch().disabled).toBe(true);
			expect(limitField().disabled).toBe(true);
		});
	});
});
