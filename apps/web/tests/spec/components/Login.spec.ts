import { flushPromises, mount } from "@vue/test-utils";
import { SIGN_IN_ERROR_MESSAGES, signInErrorSchema } from "@engageed/shared";
import axios from "axios";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Login from "../../../src/components/Login.vue";
import router from "../../../src/router";
import { resetAuth } from "../../../src/stores/auth";
import { httpError } from "../../utils";

const vuetify = createVuetify({
	components,
	directives,
});

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as {
	get: ReturnType<typeof vi.fn>
	post: ReturnType<typeof vi.fn>
};

/** Opens the sign-in page with the given query, signed out, and mounts the component. */
async function mountAt(query: Record<string, string | string[]> = {}) {
	resetAuth();
	mockedAxios.get.mockRejectedValue(httpError(401, { error: "You are not signed in." }, "/api/auth/me"));
	await router.replace({ path: "/", query });
	await flushPromises();
	const wrapper = mount(Login, { global: { plugins: [vuetify] }, attachTo: document.body });
	mounted.push(wrapper);
	await flushPromises();
	return wrapper;
}

const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(() => {
	mounted.splice(0).forEach((wrapper) => wrapper.unmount());
	resetAuth();
});

describe("the sign-in link", () => {
	test("is a real link (works without JavaScript) to start single sign-on", async () => {
		const wrapper = await mountAt();

		const link = wrapper.get("#sign-in-link");
		expect(link.element.tagName).toBe("A");
		expect(link.attributes("href")).toBe("/api/auth/login?returnTo=%2FEducatorHome");
		expect(link.text()).toBe("Sign in with your institution account");
	});

	test("is keyboard reachable: not disabled, not removed from the tab order, not hidden", async () => {
		const wrapper = await mountAt();

		const link = wrapper.get("#sign-in-link");
		expect(link.attributes("tabindex")).not.toBe("-1");
		expect(link.attributes("aria-disabled")).not.toBe("true");
		expect(link.attributes("aria-hidden")).not.toBe("true");
	});

	test("carries the page the instructor was trying to reach", async () => {
		const wrapper = await mountAt({ returnTo: "/EducatorHome?tab=sessions" });

		expect(wrapper.get("#sign-in-link").attributes("href")).toBe(
			"/api/auth/login?returnTo=%2FEducatorHome%3Ftab%3Dsessions",
		);
	});

	test.each([
		["another site", "https://evil.example/"],
		["a protocol-relative URL", "//evil.example"],
		["a backslash trick", "/\\evil.example"],
	])("ignores %s as a return path", async (_label, returnTo) => {
		const wrapper = await mountAt({ returnTo });

		expect(wrapper.get("#sign-in-link").attributes("href")).toBe("/api/auth/login?returnTo=%2FEducatorHome");
	});

	test("has no form fields", async () => {
		const wrapper = await mountAt();

		expect(wrapper.findAll("input")).toHaveLength(0);
		expect(wrapper.find("form").exists()).toBe(false);
	});
});

describe("sign-in errors", () => {
	test("every code in the contract has a message, rate_limited included", () => {
		expect(signInErrorSchema.options).toContain("rate_limited");
		for (const code of signInErrorSchema.options) {
			expect(SIGN_IN_ERROR_MESSAGES[code], code).toBeTruthy();
		}
	});

	test("no alert, and nothing focused, without a signInError", async () => {
		const wrapper = await mountAt();

		expect(wrapper.find("#sign-in-error").exists()).toBe(false);
		expect(document.activeElement).toBe(document.body);
	});

	test.each(signInErrorSchema.options)(
		"signInError=%s shows its message in an announced alert",
		async (code) => {
			const message = SIGN_IN_ERROR_MESSAGES[code];
			const wrapper = await mountAt({ signInError: code });

			const alert = wrapper.get("#sign-in-error");
			expect(alert.text()).toContain(message);
			expect(alert.attributes("role")).toBe("alert");
			// The link stays available so the instructor can try again.
			expect(wrapper.find("#sign-in-link").exists()).toBe(true);
		},
	);

	test("moves focus to the alert so it is read out on page load", async () => {
		const wrapper = await mountAt({ signInError: "failed" });

		const alert = wrapper.get("#sign-in-error");
		expect(alert.attributes("tabindex")).toBe("-1");
		expect(document.activeElement).toBe(alert.element);
	});

	test("keeps the returnTo the API sent back with the failure", async () => {
		const wrapper = await mountAt({ signInError: "cancelled", returnTo: "/EducatorHome?tab=sessions" });

		expect(wrapper.get("#sign-in-error").text()).toContain(SIGN_IN_ERROR_MESSAGES.cancelled);
		expect(wrapper.get("#sign-in-link").attributes("href")).toBe(
			"/api/auth/login?returnTo=%2FEducatorHome%3Ftab%3Dsessions",
		);
	});

	test("still refuses an off-site returnTo that comes with a failure", async () => {
		const wrapper = await mountAt({ signInError: "failed", returnTo: "//evil.example" });

		expect(wrapper.get("#sign-in-link").attributes("href")).toBe("/api/auth/login?returnTo=%2FEducatorHome");
	});

	test("drops signInError from the address so a reload does not repeat it, keeping returnTo and the message", async () => {
		const wrapper = await mountAt({ signInError: "unavailable", returnTo: "/EducatorHome" });

		expect(router.currentRoute.value.query).toEqual({ returnTo: "/EducatorHome" });
		expect(wrapper.get("#sign-in-error").text()).toContain(SIGN_IN_ERROR_MESSAGES.unavailable);
		expect(document.activeElement).toBe(wrapper.get("#sign-in-error").element);
		expect(wrapper.get("#sign-in-link").attributes("href")).toBe("/api/auth/login?returnTo=%2FEducatorHome");
	});

	test.each([
		["an unknown code", "<script>alert(1)</script>"],
		["a different case", "FAILED"],
		["an empty value", ""],
		["a repeated parameter", ["failed", "cancelled"]],
	])("ignores %s", async (_label, signInError) => {
		const wrapper = await mountAt({ signInError });

		expect(wrapper.find("#sign-in-error").exists()).toBe(false);
		expect(wrapper.text()).not.toContain("<script>");
	});
});
