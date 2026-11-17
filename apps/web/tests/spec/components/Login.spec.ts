import {flushPromises, mount} from "@vue/test-utils";
import {beforeEach, describe, expect, test, vi} from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Login from "../../../src/components/Login.vue";
import axios from "axios";
import router from "../../../src/router";
import {resetAuth, useAuth} from "../../../src/stores/auth";
import {deferred, httpError, instructor, networkError} from "../../utils";

const vuetify = createVuetify({
	components,
	directives,
});

global.ResizeObserver = require("resize-observer-polyfill");

describe("Email Validation", () => {
	test("empty email - blur", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		const email = wrapper.get("#email");

		await email.setValue("");
		await email.trigger("blur");

		expect(wrapper.html()).toContain("You must enter your email.");
	});

	test("invalid email - blur", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		const email = wrapper.get("#email");

		await email.setValue("test");
		await email.trigger("blur");

		expect(wrapper.html()).toContain("You must enter a valid email.");
	});

	test("valid email - blur", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		const email = wrapper.get("#email");

		await email.setValue("test@test.com");
		await email.trigger("blur");

		expect(wrapper.html()).not.toContain("v-messages__message");
	});
})

describe("Password Validation", () => {
	test("empty password - blur", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		const password = wrapper.get("#password");

		await password.setValue("");
		await password.trigger("blur");

		expect(wrapper.html()).toContain("You must enter your password.");
	});

	test("valid password - blur", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		const password = wrapper.get("#password");

		await password.setValue("some_password");
		await password.trigger("blur");

		expect(wrapper.html()).not.toContain("v-messages__message");
	});

	test("empty email and password - submit", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		await wrapper.get("#email").setValue("");
		await wrapper.get("#password").setValue("");

		await wrapper.find("button").trigger("click");

		expect(wrapper.html()).toContain("You must enter your email.");
		expect(wrapper.html()).toContain("You must enter your password.");
	});
})

describe("Submit button validation", () => {
	test("invalid email and no password - submit", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		await wrapper.get("#email").setValue("test");
		await wrapper.get("#password").setValue("");

		await wrapper.find("button").trigger("click");

		expect(wrapper.html()).toContain("You must enter a valid email.");
		expect(wrapper.html()).toContain("You must enter your password.");
	});

	test("valid email, and no password - submit", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		await wrapper.get("#email").setValue("test@test.com");
		await wrapper.get("#password").setValue("");

		await wrapper.find("button").trigger("click");

		expect(wrapper.get("#email-messages").html()).not.toContain(
			"v-messages__message",
		);
		expect(wrapper.html()).toContain("You must enter your password.");
	});

	test("no email, and valid password - submit", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		await wrapper.get("#email").setValue("");
		await wrapper.get("#password").setValue("some_password");

		await wrapper.find("button").trigger("click");
		expect(wrapper.html()).toContain("You must enter your email.");


		expect(router.currentRoute.value.fullPath).toBe('/');
	});
})

describe("Login API Mock Tests", () => {
	beforeEach(() => {
		resetAuth();
	});

	function mountLogin() {
		return mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});
	}

	async function submit(wrapper: ReturnType<typeof mountLogin>, email = "test@test.com", password = "SomePassword1!") {
		await wrapper.get("#email").setValue(email);
		await wrapper.get("#password").setValue(password);
		await wrapper.find("form").trigger("submit.prevent");
		await flushPromises();
	}

	test("posts the credentials as JSON to the login endpoint", async () => {
		const wrapper = mountLogin();
		const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
		// @ts-ignore
		axios.post.mockResolvedValueOnce({status: 200, data: {user: instructor}});

		await submit(wrapper, "  K1234567@KCL.ac.uk ", "SomePassword1!");

		expect(axios.post).toHaveBeenCalledTimes(1);
		expect(axios.post).toHaveBeenCalledWith(
			"/api/auth/login",
			{email: "k1234567@kcl.ac.uk", password: "SomePassword1!"},
			expect.objectContaining({headers: expect.objectContaining({"Content-Type": "application/json"})}),
		);
		expect(axios.postForm).not.toHaveBeenCalled();
		push.mockRestore();
	});

	test("401 from server - shows the server's message and stays put", async () => {
		const wrapper = mountLogin();
		const push = vi.spyOn(router, "push");
		// @ts-ignore
		axios.post.mockRejectedValueOnce(httpError(401, {error: "Incorrect email or password."}));

		await submit(wrapper);

		const alert = wrapper.get("#login-error");
		expect(alert.text()).toContain("Incorrect email or password.");
		expect(alert.attributes("role")).toBe("alert");
		expect(push).not.toHaveBeenCalled();
		expect(useAuth().user.value).toBeNull();
		expect(wrapper.html()).not.toContain("v-btn--loading");
		push.mockRestore();
	});

	test("429 from server - shows the server's rate limit message", async () => {
		const wrapper = mountLogin();
		// @ts-ignore
		axios.post.mockRejectedValueOnce(httpError(429, {error: "Too many attempts. Try again in 15 minutes."}));

		await submit(wrapper);

		expect(wrapper.get("#login-error").text()).toContain("Too many attempts. Try again in 15 minutes.");
	});

	test("400 from server - shows the server's message", async () => {
		const wrapper = mountLogin();
		// @ts-ignore
		axios.post.mockRejectedValueOnce(httpError(400, {error: "You must enter a valid email."}));

		await submit(wrapper);

		expect(wrapper.get("#login-error").text()).toContain("You must enter a valid email.");
	});

	test("503 during an outage - shows the server's message", async () => {
		const wrapper = mountLogin();
		// @ts-ignore
		axios.post.mockRejectedValueOnce(httpError(503, {error: "Service temporarily unavailable. Try again shortly."}));

		await submit(wrapper);

		expect(wrapper.get("#login-error").text()).toBe("Service temporarily unavailable. Try again shortly.");
		expect(useAuth().user.value).toBeNull();
	});

	test("network failure - shows the connection message", async () => {
		const wrapper = mountLogin();
		// @ts-ignore
		axios.post.mockRejectedValueOnce(networkError());

		await submit(wrapper);

		expect(wrapper.get("#login-error").text()).toContain("Cannot connect to server, please try again later.");
		expect(router.currentRoute.value.fullPath).toBe('/');
	});

	test("a new attempt clears the previous error", async () => {
		const wrapper = mountLogin();
		// @ts-ignore
		axios.post.mockRejectedValueOnce(httpError(401, {error: "Incorrect email or password."}));
		await submit(wrapper);
		expect(wrapper.find("#login-error").exists()).toBe(true);

		const deferredPromise = deferred();
		// @ts-ignore
		axios.post.mockReturnValueOnce(deferredPromise.promise);
		await wrapper.find("form").trigger("submit.prevent");

		expect(wrapper.find("#login-error").exists()).toBe(false);
		deferredPromise.resolve({status: 200, data: {user: instructor}});
		await flushPromises();
	});

	test("valid email and password response - stores the user and goes to the educator home", async () => {
		const wrapper = mountLogin();
		const push = vi.spyOn(router, "push").mockResolvedValue(undefined);

		await wrapper.get("#email").setValue("test@test.com");
		await wrapper.get("#password").setValue("SomePassword1!");

		const deferredPromise = deferred()
		// @ts-ignore
		axios.post.mockReturnValueOnce(deferredPromise.promise)

		expect(wrapper.html()).not.toContain('v-btn--loading')
		await wrapper.find("form").trigger("submit.prevent");

		const button = wrapper.get("#login-submit");
		expect(button.classes()).toContain('v-btn--loading')
		// The accessible name survives the loading state.
		expect(button.text()).toContain("Login")
		deferredPromise.resolve({status: 200, data: {user: instructor}})
		await flushPromises()

		expect(wrapper.html()).not.toContain('v-btn--loading')
		expect(wrapper.html()).not.toContain("v-messages__message");
		expect(wrapper.findComponent('.v-alert').exists()).toBeFalsy();
		expect(useAuth().user.value).toEqual(instructor);
		expect(push).toHaveBeenCalledWith("/EducatorHome");
		push.mockRestore();
	});

	test("returns to the page the guard redirected from", async () => {
		// @ts-ignore
		axios.get.mockRejectedValueOnce(httpError(401, {error: "You are not signed in."}, "/api/auth/me"));
		await router.replace({path: "/", query: {redirect: "/EducatorHome?tab=sessions"}});
		const wrapper = mountLogin();
		const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
		// @ts-ignore
		axios.post.mockResolvedValueOnce({status: 200, data: {user: instructor}});

		await submit(wrapper);

		expect(push).toHaveBeenCalledWith("/EducatorHome?tab=sessions");
		push.mockRestore();
	});

	test("ignores a redirect to another site", async () => {
		// @ts-ignore
		axios.get.mockRejectedValueOnce(httpError(401, {error: "You are not signed in."}, "/api/auth/me"));
		await router.replace({path: "/", query: {redirect: "//evil.example/phish"}});
		const wrapper = mountLogin();
		const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
		// @ts-ignore
		axios.post.mockResolvedValueOnce({status: 200, data: {user: instructor}});

		await submit(wrapper);

		expect(push).toHaveBeenCalledWith("/EducatorHome");
		push.mockRestore();
	});
})

describe("Accessibility", () => {
	test("fields have labels and autocomplete hints, and the button id is unique", () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		expect(wrapper.find('label[for="email"]').text()).toContain("Email");
		expect(wrapper.find('label[for="password"]').text()).toContain("Password");
		expect(wrapper.get("#email").attributes("autocomplete")).toBe("email");
		expect(wrapper.get("#password").attributes("autocomplete")).toBe("current-password");
		expect(wrapper.find("#register-submit").exists()).toBe(false);
		expect(wrapper.get("#login-submit").attributes("type")).toBe("submit");
	});
})
