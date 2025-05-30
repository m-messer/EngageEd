import { mount } from "@vue/test-utils";
import { expect, test } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Home from "../../../src/components/Home.vue";
import Login from "../../../src/components/Login.vue";
import Register from "../../../src/components/Register.vue";

const vuetify = createVuetify({
	components,
	directives,
});

global.ResizeObserver = require("resize-observer-polyfill");
// TODO: Add further unit tests of login page.
test("login shown on default", () => {
	const wrapper = mount(Home, {
		props: {},
		global: {
			components: {
				Login,
				Register,
			},
			plugins: [vuetify],
		},
	});

	// Assert the rendered text of the component
	expect(wrapper.find("#login").exists()).toBe(true);
});

test("register form shown on click", async () => {
	const wrapper = mount(Home, {
		props: {},
		global: {
			components: {
				Login,
				Register,
			},
			plugins: [vuetify],
		},
	});

	expect(wrapper.find("#login").exists()).toBe(true)

	await wrapper.findComponent('#register-btn').trigger('click')

	expect(wrapper.find("#login").exists()).toBe(false)
	expect(wrapper.find("#register").exists()).toBe(true)
});

test("login form shown on click", async () => {
	const wrapper = mount(Home, {
		props: {},
		global: {
			components: {
				Login,
				Register,
			},
			plugins: [vuetify],
		},
	});

	await wrapper.findComponent('#register-btn').trigger('click')

	expect(wrapper.find("#login").exists()).toBe(false)
	expect(wrapper.find("#register").exists()).toBe(true)

	await wrapper.findComponent('#login-btn').trigger('click')

	expect(wrapper.find("#login").exists()).toBe(true)
	expect(wrapper.find("#register").exists()).toBe(false)
});
