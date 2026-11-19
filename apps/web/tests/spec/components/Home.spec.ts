import { mount } from "@vue/test-utils";
import {expect, test, beforeAll, beforeEach, describe, vi} from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Home from "../../../src/components/Home.vue";
import Login from "../../../src/components/Login.vue";
import axios from "axios";
import {flushPromises} from "@vue/test-utils";
import router from "../../../src/router";
import {clearUser, loadCurrentUser, resetAuth, SESSION_ENDED_MESSAGE} from "../../../src/stores/auth";
import {httpError, instructor, networkError} from "../../utils";

const vuetify = createVuetify({
	components,
	directives,
});

global.ResizeObserver = require("resize-observer-polyfill");
beforeAll(() => {
	Object.defineProperty(window, 'visualViewport', {
		value: {
			width: 1024,
			height: 768,
			scale: 1,
			offsetLeft: 0,
			offsetTop: 0,
			pageTop: 0,
			pageLeft: 0,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		},
		writable: true,
	})
})


describe("Sign-in page", () => {
	beforeEach(() => {
		resetAuth();
	});

	test("shows the single sign-on link and no register option", () => {
		const wrapper = mount(Home, {
			global: {
				components: { Login },
				plugins: [vuetify],
			},
		});

		expect(wrapper.find("#login").exists()).toBe(true);
		expect(wrapper.get("#sign-in-link").text()).toBe("Sign in with your institution account");
		expect(wrapper.text()).not.toMatch(/regist/i);
		expect(wrapper.findAll("input")).toHaveLength(0);
	});

	test("links students to /join", () => {
		const wrapper = mount(Home, {
			global: {
				components: { Login },
				plugins: [vuetify],
			},
		});

		const link = wrapper.get("#join-link");
		expect(link.element.tagName).toBe("A");
		expect(link.attributes("href")).toBe("/join");
		expect(link.text()).toBe("Join a session");
	});
})

describe("Session check messages", () => {
	beforeEach(() => {
		resetAuth();
	});

	function mountHome() {
		return mount(Home, {
			global: {
				components: {
					Login,
				},
				plugins: [vuetify],
			},
		});
	}

	test("no message when the session check has not failed", () => {
		const wrapper = mountHome();

		expect(wrapper.find("#session-check-error").exists()).toBe(false);
		expect(wrapper.find("#session-notice").exists()).toBe(false);
	});

	test("shows why the session check failed, and retrying succeeds into the educator home", async () => {
		// @ts-ignore
		axios.get.mockRejectedValueOnce(httpError(503, {error: "Service temporarily unavailable. Try again shortly."}, "/api/auth/me"));
		await expect(loadCurrentUser()).rejects.toBeTruthy();

		const wrapper = mountHome();
		const alert = wrapper.get("#session-check-error");
		expect(alert.text()).toContain("Service temporarily unavailable. Try again shortly.");
		expect(alert.attributes("role")).toBe("alert");

		const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
		// @ts-ignore
		axios.get.mockResolvedValueOnce({status: 200, data: {user: instructor}});
		await wrapper.get("#session-check-retry").trigger("click");
		await flushPromises();

		expect(axios.get).toHaveBeenCalledTimes(2);
		expect(replace).toHaveBeenCalledWith("/EducatorHome");
		expect(wrapper.find("#session-check-error").exists()).toBe(false);
		replace.mockRestore();
	});

	test("retrying into a signed-in session carries on to returnTo", async () => {
		// @ts-ignore
		axios.get.mockRejectedValueOnce(networkError("/api/auth/me"));
		await expect(loadCurrentUser()).rejects.toBeTruthy();
		await router.replace({path: "/", query: {returnTo: "/EducatorHome?tab=sessions"}});

		const wrapper = mountHome();
		const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
		// @ts-ignore
		axios.get.mockResolvedValueOnce({status: 200, data: {user: instructor}});
		await wrapper.get("#session-check-retry").trigger("click");
		await flushPromises();

		expect(replace).toHaveBeenCalledWith("/EducatorHome?tab=sessions");
		replace.mockRestore();
	});

	test("retrying while the API is still unreachable keeps the message up", async () => {
		// @ts-ignore
		axios.get.mockRejectedValueOnce(networkError("/api/auth/me"));
		await expect(loadCurrentUser()).rejects.toBeTruthy();
		const wrapper = mountHome();

		// @ts-ignore
		axios.get.mockRejectedValueOnce(networkError("/api/auth/me"));
		await wrapper.get("#session-check-retry").trigger("click");
		await flushPromises();

		expect(wrapper.get("#session-check-error").text()).toContain("Cannot connect to server, please try again later.");
		expect(wrapper.html()).not.toContain("v-btn--loading");
	});

	test("retrying when signed out clears the message and leaves the sign-in link", async () => {
		// @ts-ignore
		axios.get.mockRejectedValueOnce(networkError("/api/auth/me"));
		await expect(loadCurrentUser()).rejects.toBeTruthy();
		const wrapper = mountHome();

		// @ts-ignore
		axios.get.mockRejectedValueOnce(httpError(401, {error: "You are not signed in."}, "/api/auth/me"));
		await wrapper.get("#session-check-retry").trigger("click");
		await flushPromises();

		expect(wrapper.find("#session-check-error").exists()).toBe(false);
		expect(wrapper.find("#sign-in-link").exists()).toBe(true);
	});

	test("shows a notice when the session ended", () => {
		clearUser(SESSION_ENDED_MESSAGE);
		const wrapper = mountHome();

		expect(wrapper.get("#session-notice").text()).toContain(SESSION_ENDED_MESSAGE);
	});
})
