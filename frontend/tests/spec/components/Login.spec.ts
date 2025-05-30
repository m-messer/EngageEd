import { mount } from "@vue/test-utils";
import { expect, test } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Login from "../../../src/components/Login.vue";

const vuetify = createVuetify({
	components,
	directives,
});

global.ResizeObserver = require("resize-observer-polyfill");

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

test("empty password - blur", async () => {
	const wrapper = mount(Login, {
		props: {},
		global: {
			plugins: [vuetify],
		},
	});

	const email = wrapper.get("#password");

	await email.setValue("");
	await email.trigger("blur");

	expect(wrapper.html()).toContain("You must enter your password.");
});

test("valid password - blur", async () => {
	const wrapper = mount(Login, {
		props: {},
		global: {
			plugins: [vuetify],
		},
	});

	const email = wrapper.get("#password");

	await email.setValue("some_password");
	await email.trigger("blur");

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

test("valid email, and valid password - submit", async () => {
	const wrapper = mount(Login, {
		props: {},
		global: {
			plugins: [vuetify],
		},
	});

	await wrapper.get("#email").setValue("test@test.com");
	await wrapper.get("#password").setValue("some_password");

	await wrapper.find("button").trigger("click");
	expect(wrapper.html()).not.toContain("v-messages__message");
});
