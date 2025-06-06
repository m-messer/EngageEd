import {flushPromises, mount} from "@vue/test-utils";
import {beforeEach, describe, expect, test} from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Register from "../../../src/components/Register.vue";
import axios from "axios";

const vuetify = createVuetify({
    components,
    directives,
});

function deferred<T>() {
    let resolve!: (value: any) => void;
    const promise = new Promise<any>((res) => { resolve = res });
    return { promise, resolve };
}

global.ResizeObserver = require("resize-observer-polyfill");

describe("Email validation", () => {
    beforeEach(() => {
        // @ts-ignore
        axios.post.mockResolvedValueOnce({data: { success: false}})
    })
    test("empty email - blur", async () => {
        const wrapper = mount(Register, {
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
        const wrapper = mount(Register, {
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

    test("email taken - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        // @ts-ignore
        axios.post.mockResolvedValueOnce({data: { success: false}})

        const email = wrapper.get("#email");

        await email.setValue("test@test.com");
        await email.trigger("blur");
        await new Promise(resolve => setTimeout(resolve, 0))

        expect(wrapper.html()).toContain("This email is already in use.");
    });

    test("valid email - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        // @ts-ignore
        axios.post.mockResolvedValueOnce({data: { success: true}})

        const email = wrapper.get("#email");

        await email.setValue("test@test.com");
        await email.trigger("blur");

        expect(wrapper.html()).not.toContain("v-messages__message");
    });

    test("empty confirm email - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const email = wrapper.get("#confirm-email");

        await email.setValue("");
        await email.trigger("blur");

        expect(wrapper.html()).toContain("You must confirm your email.");
    });

    test("email and confirm email do not match - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const email = wrapper.get("#email");
        const confirmEmail = wrapper.get("#confirm-email");

        await email.setValue("correct@email.com");
        await confirmEmail.setValue("incorrect@email.com");
        await confirmEmail.trigger("blur");

        expect(wrapper.html()).toContain("Your email does not match.");
    });

    test("email and confirm email do match - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const email = wrapper.get("#email");
        const confirmEmail = wrapper.get("#confirm-email");

        await email.setValue("correct@email.com");
        await confirmEmail.setValue("correct@email.com");
        await confirmEmail.trigger("blur");

        expect(wrapper.html()).not.toContain("v-messages__message");
    });
})

describe("Password Validation", () => {
    test("empty password - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const password = wrapper.get("#password");

        await password.setValue("");
        await password.trigger("blur");

        expect(wrapper.html()).toContain("You must enter a password.");
    });

    test("invalid password - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const password = wrapper.get("#password");

        await password.setValue("some_password");
        await password.trigger("blur");

        expect(wrapper.html()).toContain("Your password must contain an uppercase letter, " +
            "a number and a symbol (@.#!%*?&amp;), be between 8 and 15 characters long.");
    });

    test("valid password - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const password = wrapper.get("#password");

        await password.setValue("SomePassword!1");
        await password.trigger("blur");

        expect(wrapper.html()).not.toContain("v-messages__message");
    });

    test("empty confirm password - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const password = wrapper.get("#confirm-password");

        await password.setValue("");
        await password.trigger("blur");

        expect(wrapper.html()).toContain("You must confirm your password.");
    });

    test("password and confirm password do not match - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const password = wrapper.get("#password");
        const confirmPassword = wrapper.get("#confirm-password");

        await password.setValue("SomePassword!1");
        await confirmPassword.setValue("SomeOtherPassword1@");
        await confirmPassword.trigger("blur");

        expect(wrapper.html()).toContain("Your password does not match.");
    });

    test("password and confirm password do match - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const password = wrapper.get("#password");
        const confirmPassword = wrapper.get("#confirm-password");

        await password.setValue("SomePassword!1");
        await confirmPassword.setValue("SomePassword!1");
        await confirmPassword.trigger("blur");

        expect(wrapper.html()).not.toContain("v-messages__message");
    });

})

describe("Submit Tests", () => {
    test("empty email and password - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#email").setValue("");
        await wrapper.get("#confirm-email").setValue("");
        await wrapper.get("#password").setValue("");
        await wrapper.get("#confirm-password").setValue("");

        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.html()).toContain("You must enter your email.");
        expect(wrapper.html()).toContain("You must confirm your email.");
        expect(wrapper.html()).toContain("You must enter a password.");
        expect(wrapper.html()).toContain("You must confirm your password.");

        expect(wrapper.emitted('registered')).not.toBeTruthy()
    });

    test("invalid email and no password - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#email").setValue("test");
        await wrapper.get("#confirm-email").setValue("");
        await wrapper.get("#password").setValue("");
        await wrapper.get("#confirm-password").setValue("");

        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.html()).toContain("You must enter a valid email.");
        expect(wrapper.html()).toContain("You must confirm your email.");
        expect(wrapper.html()).toContain("You must enter a password.");
        expect(wrapper.html()).toContain("You must confirm your password.");

        expect(wrapper.emitted('registered')).not.toBeTruthy()
    });

    test("valid email, and no password - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("test@test.com");
        await wrapper.get("#password").setValue("");
        await wrapper.get("#confirm-password").setValue("");

        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.get("#email-messages").html()).not.toContain(
            "v-messages__message",
        );
        expect(wrapper.html()).toContain("You must enter a password.");
        expect(wrapper.html()).toContain("You must confirm your password.");

        expect(wrapper.emitted('registered')).not.toBeTruthy()
    });

    test("valid email, and invalid password - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("test@test.com");
        await wrapper.get("#password").setValue("some_password");
        await wrapper.get("#confirm-password").setValue("some_password");

        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.get("#email-messages").html()).not.toContain(
            "v-messages__message",
        );
        expect(wrapper.html()).toContain("Your password must contain an uppercase letter, " +
            "a number and a symbol (@.#!%*?&amp;), be between 8 and 15 characters long.");

        expect(wrapper.emitted('registered')).not.toBeTruthy()
    });

    test("emails and passwords do not match - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("other@test.com");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("OtherPassword1!");

        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.html()).toContain("Your email does not match.");
        expect(wrapper.html()).toContain("Your password does not match.");
        expect(wrapper.emitted('registered')).not.toBeTruthy()
    });

    test("error from server on - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("test@test.com");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("SomePassword1!");

        // @ts-ignore
        axios.postForm.mockResolvedValueOnce({data: { registered: 'An error has occurred when registering.'}})

        await wrapper.find("form").trigger("submit.prevent");
        await new Promise(resolve => setTimeout(resolve, 0))
        // TODO: Add expect for loading wheel on submit

        expect(wrapper.html()).toContain('An error has occurred when registering.')
        expect(wrapper.emitted('registered')).not.toBeTruthy()


    });

    test("valid email, and valid password - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("test@test.com");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("SomePassword1!");

        const deferredPromise = deferred()
        // @ts-ignore
        axios.postForm.mockResolvedValueOnce(deferredPromise.promise)

        expect(wrapper.html()).not.toContain('v-btn--loading')
        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.html()).toContain('v-btn--loading')
        deferredPromise.resolve({data: {registered: true}})
        await flushPromises()

        expect(wrapper.html()).not.toContain('v-btn--loading')

        expect(wrapper.html()).not.toContain("v-messages__message");
        expect(wrapper.findComponent('.v-alert').exists()).toBeFalsy();
        expect(wrapper.emitted('registered')).toBeTruthy()
    });

    test("valid email - different cases, and valid password - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("TEST@test.com");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("SomePassword1!");

        const deferredPromise = deferred()
        // @ts-ignore
        axios.postForm.mockResolvedValueOnce(deferredPromise.promise)

        expect(wrapper.html()).not.toContain('v-btn--loading')
        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.html()).toContain('v-btn--loading')
        deferredPromise.resolve({data: {registered: true}})
        await flushPromises()

        expect(wrapper.html()).not.toContain('v-btn--loading')
        expect(wrapper.html()).not.toContain("v-messages__message");
        expect(wrapper.findComponent('.v-alert').exists()).toBeFalsy();
        expect(wrapper.emitted('registered')).toBeTruthy()
    });
})
