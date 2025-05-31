import { mount } from "@vue/test-utils";
import {describe, expect, test} from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Register from "../../../src/components/Register.vue";

const vuetify = createVuetify({
    components,
    directives,
});

global.ResizeObserver = require("resize-observer-polyfill");

describe("Email validation", () => {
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

    test("valid email - blur", async () => {
        const wrapper = mount(Register, {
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

    test("invalid confirm email - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const email = wrapper.get("#confirm-email");

        await email.setValue("test");
        await email.trigger("blur");

        expect(wrapper.html()).toContain("You must confirm a valid email.");
    });

    test("valid confirm email - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const email = wrapper.get("#confirm-email");

        await email.setValue("test@test.com");
        await email.trigger("blur");

        expect(wrapper.html()).not.toContain("v-messages__message");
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

        expect(wrapper.html()).toContain("You must enter your password.");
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

        expect(wrapper.html()).toContain("You must enter your password.");
    });

    test("valid confirm password - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const password = wrapper.get("#confirm-password");

        await password.setValue("some_password");
        await password.trigger("blur");

        expect(wrapper.html()).not.toContain("v-messages__message");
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

        await wrapper.find("button").trigger("click");

        expect(wrapper.html()).toContain("You must enter your email.");
        expect(wrapper.html()).toContain("You must confirm your email.");
        expect(wrapper.html()).toContain("You must enter your password.");
        expect(wrapper.html()).toContain("You must confirm your password.");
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

        await wrapper.find("button").trigger("click");

        expect(wrapper.html()).toContain("You must enter a valid email.");
        expect(wrapper.html()).toContain("You must confirm your email.");
        expect(wrapper.html()).toContain("You must enter your password.");
        expect(wrapper.html()).toContain("You must confirm your password.");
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

        await wrapper.find("button").trigger("click");

        expect(wrapper.get("#email-messages").html()).not.toContain(
            "v-messages__message",
        );
        expect(wrapper.html()).toContain("You must enter your password.");
        expect(wrapper.html()).toContain("You must confirm your password.");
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

        await wrapper.find("button").trigger("click");

        expect(wrapper.get("#email-messages").html()).not.toContain(
            "v-messages__message",
        );
        expect(wrapper.html()).toContain("Your password must contain an uppercase letter, " +
            "a number and a symbol (@.#!%*?&), be between 8 and 15 characters long.");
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

        await wrapper.find("button").trigger("click");

        expect(wrapper.html()).toContain("Your email address must match.");
        expect(wrapper.html()).toContain("Your password does not match.");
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

        await wrapper.find("button").trigger("click");
        expect(wrapper.html()).not.toContain("v-messages__message");
    });
})
