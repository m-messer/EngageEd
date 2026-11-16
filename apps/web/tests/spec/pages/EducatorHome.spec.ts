import { flushPromises, mount } from "@vue/test-utils";
import axios from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import EducatorHome from "../../../src/pages/EducatorHome.vue";
import router from "../../../src/router";
import { resetAuth, setUser, useAuth } from "../../../src/stores/auth";
import { deferred, httpError, instructor, networkError } from "../../utils";

const vuetify = createVuetify({
	components,
	directives,
});

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as { post: ReturnType<typeof vi.fn> };

function mountPage() {
	return mount(EducatorHome, {
		global: {
			plugins: [vuetify],
		},
	});
}

describe("EducatorHome", () => {
	beforeEach(() => {
		resetAuth();
		setUser(instructor);
	});

	test("shows the product name, the instructor's name and a log out button", () => {
		const wrapper = mountPage();

		expect(wrapper.find("header").text()).toContain("EngageEd");
		expect(wrapper.get("#educator-name").text()).toBe("Ada Lovelace");
		expect(wrapper.get("#logout-btn").text()).toBe("Log out");
		expect(wrapper.find("h1").exists()).toBe(true);
	});

	test("log out calls the API, clears the state and returns to /", async () => {
		const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
		const pending = deferred();
		mockedAxios.post.mockReturnValueOnce(pending.promise);
		const wrapper = mountPage();

		await wrapper.get("#logout-btn").trigger("click");
		expect(wrapper.get("#logout-btn").classes()).toContain("v-btn--loading");
		expect(wrapper.get("#logout-btn").text()).toContain("Log out");

		pending.resolve({ status: 204, data: "" });
		await flushPromises();

		expect(mockedAxios.post).toHaveBeenCalledWith("/api/auth/logout", {}, expect.anything());
		expect(useAuth().user.value).toBeNull();
		expect(replace).toHaveBeenCalledWith("/");
		replace.mockRestore();
	});

	test("log out when the session had already ended still returns to /", async () => {
		const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
		mockedAxios.post.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/logout"));
		const wrapper = mountPage();

		await wrapper.get("#logout-btn").trigger("click");
		await flushPromises();

		expect(useAuth().user.value).toBeNull();
		expect(replace).toHaveBeenCalledWith("/");
		replace.mockRestore();
	});

	test("log out failing to reach the server shows a message and keeps the instructor signed in", async () => {
		const replace = vi.spyOn(router, "replace");
		mockedAxios.post.mockRejectedValueOnce(networkError("/api/auth/logout"));
		const wrapper = mountPage();

		await wrapper.get("#logout-btn").trigger("click");
		await flushPromises();

		const alert = wrapper.get("#logout-error");
		expect(alert.text()).toContain("Cannot connect to server, please try again later.");
		expect(alert.attributes("role")).toBe("alert");
		expect(useAuth().user.value).toEqual(instructor);
		expect(replace).not.toHaveBeenCalled();
		replace.mockRestore();
	});
});
