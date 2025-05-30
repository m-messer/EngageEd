import { expect, test, describe } from "vitest";
import {
    validatePasswordPresent,
    validateEmail,
    validateEmailMatch,
    validatePasswordMatch,
    validatePasswordRequirement
} from "../../../src/validators/LoginRegisterValidator";


describe("Email and Password Validation Tests", () => {

    test('empty email', () => {
        expect(validateEmail("")).toBe("You must enter your email.")
    })

    test('invalid email', () => {
        expect(validateEmail("test")).toBe("You must enter a valid email.")
    })

    test('valid email', () => {
        expect(validateEmail("test@test.com")).toBe(true)
    })

    test('email match', () => {
        expect(validateEmailMatch('Some_Password', 'Some_Password')).toBe(true)
    })

    test('email do not match', () => {
        expect(validateEmailMatch('Some_Password', 'SomeOtherPassword')).toBe("Your email address must match.")
    })

    test('empty password', () => {
        expect(validatePasswordPresent('')).toBe("You must enter your password.")
    })

    test('password present', () => {
        expect(validatePasswordPresent('some_password')).toBe(true)
    })

    test('password match', () => {
        expect(validatePasswordMatch('Some_Password', 'Some_Password')).toBe(true)
    })

    test('password do not match', () => {
        expect(validatePasswordMatch('Some_Password', 'SomeOtherPassword')).toBe("Your password does not match.")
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