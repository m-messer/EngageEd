import {beforeAll, describe, expect, test, vi} from "vitest";
import {
    validateEmail, validateEmailIsAvailable,
    validateFieldMatch,
    validateFieldPresent,
    validatePasswordRequirement
} from "../../../src/validators/LoginRegisterValidator";
import axios from "axios";

vi.mock('axios')

describe("Email and Password Validation Tests", () => {

    test('empty email', () => {
        expect(validateFieldPresent("")).toBe("You must enter your email.")
    })

    test('invalid email', () => {
        expect(validateEmail("test")).toBe("You must enter a valid email.")
    })

    test('valid email', () => {
        expect(validateEmail("test@test.com")).toBe(true)
    })

    test('field match', () => {
        expect(validateFieldMatch('Some_Password', 'Some_Password',
            "Your email address must match.")).toBe(true)
    })

    test('field do not match', () => {
        expect(validateFieldMatch('Some_Password', 'SomeOtherPassword',
            "Your email address must match.")).toBe("Your email address must match.")
    })

    test('empty password', () => {
        expect(validateFieldPresent('', "You must enter your password.")).toBe("You must enter your password.")
    })

    test('password present', () => {
        expect(validateFieldPresent('some_password', "You must enter your password.")).toBe(true)
    })

    test('new password matches required format', () => {
        expect(validatePasswordRequirement('Uppercase1!')).toBe(true)
    })

    test('new password missing number', () => {
        expect(validatePasswordRequirement('Uppercase')).toBe("Your password must contain an uppercase letter, " +
            "a number and a symbol (@.#!%*?&), be between 8 and 15 characters long.")
    })

    test('new password missing uppercase letter', () => {
        expect(validatePasswordRequirement('uppercase1!')).toBe("Your password must contain an uppercase letter," +
            " a number and a symbol (@.#!%*?&), be between 8 and 15 characters long.")
    })

    test('new password missing symbol', () => {
        expect(validatePasswordRequirement('Uppercase1')).toBe("Your password must contain an uppercase letter, " +
            "a number and a symbol (@.#!%*?&), be between 8 and 15 characters long.")
    })

    test('password to short', () => {
        expect(validatePasswordRequirement('Short!1')).toBe("Your password must contain an uppercase letter, " +
            "a number and a symbol (@.#!%*?&), be between 8 and 15 characters long.")
    })

    test('password to long', () => {
        expect(validatePasswordRequirement('LongerLongerLonger!1')).toBe("Your password must contain an uppercase letter, " +
            "a number and a symbol (@.#!%*?&), be between 8 and 15 characters long.")
    })
})


describe("API Validation Tests", () => {

    test('email entered is already in use', async () => {
        // @ts-ignore
        axios.post.mockResolvedValue({data: { success: false}})

        const isValidEmail = await validateEmailIsAvailable("some_email")
        expect(isValidEmail).toBe("This email is already in use.")

    })

    test('email entered is not in use', async () => {
        // @ts-ignore
        axios.post.mockResolvedValue({data: { success: true}})

        const isValidEmail = await validateEmailIsAvailable("some_email")
        expect(isValidEmail).toBe(true)
    })
})