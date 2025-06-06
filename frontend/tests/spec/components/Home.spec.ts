import { mount } from "@vue/test-utils";
import {expect, test, beforeAll, describe, vi} from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Home from "../../../src/components/Home.vue";
import Login from "../../../src/components/Login.vue";
import Register from "../../../src/components/Register.vue";
import {nextTick} from "vue";
import axios from "axios";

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


describe('Login and Register Form Interaction Tests', () => {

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

	test("login shown on register submit", async () => {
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

		// @ts-ignore
		axios.postForm.mockResolvedValueOnce({data: { registered: true}})

		expect(wrapper.find("#login").exists()).toBe(true)

		await wrapper.findComponent('#register-btn').trigger('click')
		expect(wrapper.find("#login").exists()).toBe(false)
		expect(wrapper.find("#register").exists()).toBe(true)

		await wrapper.get("#email").setValue("test@test.com");
		await wrapper.get("#confirm-email").setValue("test@test.com");
		await wrapper.get("#password").setValue("SomePassword1!");
		await wrapper.get("#confirm-password").setValue("SomePassword1!");

		await wrapper.findComponent('form').trigger('submit.prevent')

		expect(wrapper.find("#register").exists()).toBe(false)
		expect(wrapper.find("#login").exists()).toBe(true)
	});

	test("registered toast shown on register submit", async () => {
		const wrapper = mount(Home, {
			attachTo: document.body,
			global: {
				components: {
					Login,
					Register,
				},
				plugins: [vuetify],
			},
		});

		// @ts-ignore
		axios.postForm.mockResolvedValueOnce({data: { registered: true}})

		expect(wrapper.find("#login").exists()).toBe(true)

		await wrapper.findComponent('#register-btn').trigger('click')
		expect(wrapper.find("#login").exists()).toBe(false)
		expect(wrapper.find("#register").exists()).toBe(true)

		await wrapper.get("#email").setValue("test@test.com");
		await wrapper.get("#confirm-email").setValue("test@test.com");
		await wrapper.get("#password").setValue("SomePassword1!");
		await wrapper.get("#confirm-password").setValue("SomePassword1!");

		await wrapper.findComponent('form').trigger('submit.prevent')
		await nextTick()

		expect(wrapper.find("#register").exists()).toBe(false)
		expect(wrapper.find("#login").exists()).toBe(true)
		const toast = document.body.querySelector('.v-snackbar')
		expect(toast).not.toBeNull()
		expect(toast.textContent).toBe("You have successfully registered, please login.")
	});
})
