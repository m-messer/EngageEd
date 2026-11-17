import {flushPromises, mount} from "@vue/test-utils";
import {describe, expect, test} from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import Register from "../../../src/components/Register.vue";
import axios from "axios";
import {deferred, httpError, instructor, networkError} from "../../utils";
import {PASSWORD_HINT} from "../../../src/validators/LoginRegisterValidator";

const PASSWORD_REQUIREMENT = "Your password must be between 8 and 128 characters long " +
    "and contain an uppercase letter, a lowercase letter, a number and a symbol.";

const vuetify = createVuetify({
    components,
    directives,
});

global.ResizeObserver = require("resize-observer-polyfill");

describe("Display name validation", () => {
    test("empty name - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const name = wrapper.get("#display-name");

        await name.setValue("");
        await name.trigger("blur");

        expect(wrapper.html()).toContain("You must enter your name.");
    });

    test("whitespace-only name - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const name = wrapper.get("#display-name");

        await name.setValue("   ");
        await name.trigger("blur");

        expect(wrapper.html()).toContain("You must enter your name.");
    });

    test("name too long - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const name = wrapper.get("#display-name");

        await name.setValue("a".repeat(81));
        await name.trigger("blur");

        expect(wrapper.html()).toContain("Your name must be at most 80 characters long.");
    });

    test("valid name - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const name = wrapper.get("#display-name");

        await name.setValue("Ada Lovelace");
        await name.trigger("blur");

        expect(wrapper.find(".v-input--error").exists()).toBe(false);
    });
})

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

    test("valid email - blur does not ask the server whether it is taken", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const email = wrapper.get("#email");

        await email.setValue("test@test.com");
        await email.trigger("blur");
        await flushPromises();

        expect(wrapper.find(".v-input--error").exists()).toBe(false);
        expect(axios.post).not.toHaveBeenCalled();
        expect(axios.get).not.toHaveBeenCalled();
    });

    test("email with digits and plus - blur", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const email = wrapper.get("#email");

        await email.setValue("k1234567+engage@kcl.ac.uk");
        await email.trigger("blur");

        expect(wrapper.find(".v-input--error").exists()).toBe(false);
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

        expect(wrapper.find(".v-input--error").exists()).toBe(false);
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

        expect(wrapper.html()).toContain(PASSWORD_REQUIREMENT);
        expect(wrapper.find(".v-input--error").exists()).toBe(true);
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

        expect(wrapper.find(".v-input--error").exists()).toBe(false);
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

        expect(wrapper.find(".v-input--error").exists()).toBe(false);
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

        await wrapper.get("#display-name").setValue("");
        await wrapper.get("#email").setValue("");
        await wrapper.get("#confirm-email").setValue("");
        await wrapper.get("#password").setValue("");
        await wrapper.get("#confirm-password").setValue("");

        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.html()).toContain("You must enter your name.");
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

        await wrapper.get("#display-name").setValue("Ada Lovelace");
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

        await wrapper.get("#display-name").setValue("Ada Lovelace");
        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("test@test.com");
        await wrapper.get("#password").setValue("some_password");
        await wrapper.get("#confirm-password").setValue("some_password");

        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.get("#email-messages").html()).not.toContain(
            "v-messages__message",
        );
        expect(wrapper.html()).toContain(PASSWORD_REQUIREMENT);

        expect(wrapper.emitted('registered')).not.toBeTruthy()
    });

    test("emails and passwords do not match - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#display-name").setValue("Ada Lovelace");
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

        await wrapper.get("#display-name").setValue("Ada Lovelace");
        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("test@test.com");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("SomePassword1!");

        // @ts-ignore
        axios.post.mockRejectedValueOnce(httpError(400, {error: 'An error has occurred when registering.'}, "/api/auth/register"))

        await wrapper.find("form").trigger("submit.prevent");
        await flushPromises()

        const alert = wrapper.get("#register-error")
        expect(alert.text()).toContain('An error has occurred when registering.')
        expect(alert.attributes("role")).toBe("alert")
        expect(wrapper.emitted('registered')).not.toBeTruthy()
    });

    test("valid email, and valid password - submit", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        await wrapper.get("#display-name").setValue("Ada Lovelace");
        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("test@test.com");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("SomePassword1!");

        const deferredPromise = deferred()
        // @ts-ignore
        axios.post.mockReturnValueOnce(deferredPromise.promise)

        expect(wrapper.html()).not.toContain('v-btn--loading')
        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.html()).toContain('v-btn--loading')
        deferredPromise.resolve({status: 201, data: {user: instructor}})
        await flushPromises()

        expect(wrapper.html()).not.toContain('v-btn--loading')

        expect(wrapper.find(".v-input--error").exists()).toBe(false);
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

        await wrapper.get("#display-name").setValue("Ada Lovelace");
        await wrapper.get("#email").setValue("test@test.com");
        await wrapper.get("#confirm-email").setValue("TEST@test.com");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("SomePassword1!");

        const deferredPromise = deferred()
        // @ts-ignore
        axios.post.mockReturnValueOnce(deferredPromise.promise)

        expect(wrapper.html()).not.toContain('v-btn--loading')
        await wrapper.find("form").trigger("submit.prevent");

        expect(wrapper.html()).toContain('v-btn--loading')
        deferredPromise.resolve({status: 201, data: {user: instructor}})
        await flushPromises()

        expect(wrapper.html()).not.toContain('v-btn--loading')
        expect(wrapper.find(".v-input--error").exists()).toBe(false);
        expect(wrapper.findComponent('.v-alert').exists()).toBeFalsy();
        expect(wrapper.emitted('registered')).toBeTruthy()
    });
})

describe("Register API Tests", () => {
    function mountRegister() {
        return mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });
    }

    async function fillAndSubmit(wrapper: ReturnType<typeof mountRegister>) {
        await wrapper.get("#display-name").setValue("  Ada Lovelace ");
        await wrapper.get("#email").setValue("K1234567@kcl.ac.uk");
        await wrapper.get("#confirm-email").setValue("k1234567@kcl.ac.uk");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("SomePassword1!");
        await wrapper.find("form").trigger("submit.prevent");
        await flushPromises();
    }

    test("posts exactly email, displayName and password as JSON, then emits registered on 201", async () => {
        const wrapper = mountRegister();
        // @ts-ignore
        axios.post.mockResolvedValueOnce({status: 201, data: {user: instructor}});

        await fillAndSubmit(wrapper);

        expect(axios.post).toHaveBeenCalledTimes(1);
        // @ts-ignore
        const [url, body, config] = axios.post.mock.calls[0];
        expect(url).toBe("/api/auth/register");
        expect(body).toStrictEqual({email: "k1234567@kcl.ac.uk", displayName: "Ada Lovelace", password: "SomePassword1!"});
        expect(config.headers["Content-Type"]).toBe("application/json");
        expect(axios.postForm).not.toHaveBeenCalled();
        expect(wrapper.emitted('registered')).toHaveLength(1);
    });

    test("409 - shows the server's message against the email field", async () => {
        const wrapper = mountRegister();
        // @ts-ignore
        axios.post.mockRejectedValueOnce(httpError(409, {error: "This email is already in use."}, "/api/auth/register"));

        await fillAndSubmit(wrapper);

        expect(wrapper.get("#email-messages").text()).toContain("This email is already in use.");
        expect(wrapper.find("#register-error").exists()).toBe(false);
        expect(wrapper.emitted('registered')).not.toBeTruthy();
        expect(wrapper.html()).not.toContain('v-btn--loading');

        // Editing the email clears the server's message.
        await wrapper.get("#email").setValue("other@kcl.ac.uk");
        expect(wrapper.get("#email-messages").text()).not.toContain("This email is already in use.");
    });

    test("429 - shows the server's message in the alert", async () => {
        const wrapper = mountRegister();
        // @ts-ignore
        axios.post.mockRejectedValueOnce(httpError(429, {error: "Too many attempts. Try again later."}, "/api/auth/register"));

        await fillAndSubmit(wrapper);

        expect(wrapper.get("#register-error").text()).toContain("Too many attempts. Try again later.");
        expect(wrapper.emitted('registered')).not.toBeTruthy();
    });

    test("network failure - shows the connection message", async () => {
        const wrapper = mountRegister();
        // @ts-ignore
        axios.post.mockRejectedValueOnce(networkError("/api/auth/register"));

        await fillAndSubmit(wrapper);

        expect(wrapper.get("#register-error").text()).toContain("Cannot connect to server, please try again later.");
        expect(wrapper.emitted('registered')).not.toBeTruthy();
    });

    test("invalid form - nothing is sent", async () => {
        const wrapper = mountRegister();

        await wrapper.get("#display-name").setValue("");
        await wrapper.get("#email").setValue("k1234567@kcl.ac.uk");
        await wrapper.get("#confirm-email").setValue("k1234567@kcl.ac.uk");
        await wrapper.get("#password").setValue("SomePassword1!");
        await wrapper.get("#confirm-password").setValue("SomePassword1!");
        await wrapper.find("form").trigger("submit.prevent");
        await flushPromises();

        expect(axios.post).not.toHaveBeenCalled();
        expect(wrapper.html()).toContain("You must enter your name.");
    });
})

describe("Accessibility", () => {
    test("every field has a visible label and an autocomplete hint", () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
        });

        const expected: Record<string, [string, string]> = {
            "display-name": ["Your name", "name"],
            "email": ["Email", "email"],
            "confirm-email": ["Confirm Email", "email"],
            "password": ["New Password", "new-password"],
            "confirm-password": ["Confirm Password", "new-password"],
        };
        for (const [id, [label, autocomplete]] of Object.entries(expected)) {
            expect(wrapper.find(`label[for="${id}"]`).text()).toContain(label);
            expect(wrapper.get(`#${id}`).attributes("autocomplete")).toBe(autocomplete);
        }
    });

    function describedBy(wrapper: ReturnType<typeof mount>, inputId: string) {
        const ids = (wrapper.get(`#${inputId}`).attributes("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
        return ids.map(id => document.getElementById(id)?.textContent ?? "").join(" ");
    }

    test("the password requirements are shown before the instructor types, and are tied to the field", () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
            attachTo: document.body,
        });

        expect(PASSWORD_HINT).toContain("8 to 128 characters");
        expect(describedBy(wrapper, "password")).toContain(PASSWORD_HINT);
        wrapper.unmount();
    });

    test("a failed password rule is tied to the field too", async () => {
        const wrapper = mount(Register, {
            props: {},
            global: {
                plugins: [vuetify],
            },
            attachTo: document.body,
        });

        await wrapper.get("#password").setValue("short");
        await wrapper.get("#password").trigger("blur");

        expect(describedBy(wrapper, "password")).toContain(PASSWORD_REQUIREMENT);
        wrapper.unmount();
    });
})
