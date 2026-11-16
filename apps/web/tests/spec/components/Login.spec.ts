import {flushPromises, mount} from "@vue/test-utils";
import {describe, expect, test} from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Login from "../../../src/components/Login.vue";
import "axios"
import axios from "axios";
import router from "../../../src/router";
import {deferred} from "../../utils";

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
	test("error from server on - submit", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		await wrapper.get("#email").setValue("test@test.com");
		await wrapper.get("#password").setValue("SomePassword1!");

		// @ts-ignore
		axios.postForm.mockResolvedValueOnce({data: { login: 'An error has occurred when trying to login.'}})

		await wrapper.find("form").trigger("submit.prevent");
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(wrapper.html()).toContain('An error has occurred when trying to login.')
		expect(router.currentRoute.value.fullPath).toBe('/');
	});

	test("valid email and password response", async () => {
		const wrapper = mount(Login, {
			props: {},
			global: {
				plugins: [vuetify],
			},
		});

		await wrapper.get("#email").setValue("test@test.com");
		await wrapper.get("#password").setValue("SomePassword1!");

		const deferredPromise = deferred()
		// @ts-ignore
		axios.postForm.mockResolvedValueOnce(deferredPromise.promise)

		expect(wrapper.html()).not.toContain('v-btn--loading')
		await wrapper.find("form").trigger("submit.prevent");

		expect(wrapper.html()).toContain('v-btn--loading')
		deferredPromise.resolve({data: {login: true}})
		await flushPromises()

		expect(wrapper.html()).not.toContain('v-btn--loading')

		expect(wrapper.html()).not.toContain("v-messages__message");
		expect(wrapper.findComponent('.v-alert').exists()).toBeFalsy();
		expect(router.currentRoute.value.fullPath).toBe('/');
	});
})