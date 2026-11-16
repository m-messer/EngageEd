import { describe, expect, test} from "vitest";
import {
    displayNameRule,
    emailRule,
    loginPasswordRule,
    newPasswordRule,
    PASSWORD_HINT,
    validateFieldMatch,
    validateFieldPresent,
    zodRule,
} from "../../../src/validators/LoginRegisterValidator";
import {emailSchema} from "@engageed/shared";

const PASSWORD_REQUIREMENT = "Your password must be between 8 and 128 characters long " +
    "and contain an uppercase letter, a lowercase letter, a number and a symbol.";

describe("Email and Password Validation Tests", () => {

    test('empty email', () => {
        expect(validateFieldPresent("")).toBe("You must enter your email.")
        expect(emailRule("")).toBe("You must enter your email.")
        expect(emailRule(undefined)).toBe("You must enter your email.")
    })

    test('invalid email', () => {
        expect(emailRule("test")).toBe("You must enter a valid email.")
    })

    test('valid email', () => {
        expect(emailRule("test@test.com")).toBe(true)
    })

    test('valid email with digits and plus', () => {
        expect(emailRule("k1234567@kcl.ac.uk")).toBe(true)
        expect(emailRule("ada+engage@kcl.ac.uk")).toBe(true)
    })

    test('valid email with surrounding spaces and capitals', () => {
        expect(emailRule("  Test@Test.com ")).toBe(true)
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
        expect(loginPasswordRule('')).toBe("You must enter your password.")
    })

    test('password present', () => {
        expect(validateFieldPresent('some_password', "You must enter your password.")).toBe(true)
        expect(loginPasswordRule('some_password')).toBe(true)
    })

    test('new password matches required format', () => {
        expect(newPasswordRule('Uppercase1!')).toBe(true)
    })

    test('new password may use any symbol', () => {
        expect(newPasswordRule('Uppercase1~')).toBe(true)
        expect(newPasswordRule('Upper case 1')).toBe(true)
    })

    test('empty new password', () => {
        expect(newPasswordRule('')).toBe("You must enter a password.")
    })

    test('new password missing number', () => {
        expect(newPasswordRule('Uppercase!')).toBe(PASSWORD_REQUIREMENT)
    })

    test('new password missing uppercase letter', () => {
        expect(newPasswordRule('uppercase1!')).toBe(PASSWORD_REQUIREMENT)
    })

    test('new password missing lowercase letter', () => {
        expect(newPasswordRule('UPPERCASE1!')).toBe(PASSWORD_REQUIREMENT)
    })

    test('new password missing symbol', () => {
        expect(newPasswordRule('Uppercase1')).toBe(PASSWORD_REQUIREMENT)
    })

    test('password to short', () => {
        expect(newPasswordRule('Short!1')).toBe(PASSWORD_REQUIREMENT)
    })

    test('password at the old 15 character cap is now fine', () => {
        expect(newPasswordRule('LongerLongerLonger!1')).toBe(true)
    })

    test('password to long', () => {
        expect(newPasswordRule('Aa1!' + 'x'.repeat(125))).toBe(PASSWORD_REQUIREMENT)
    })

    test('password hint states the shared limits', () => {
        expect(PASSWORD_HINT).toContain("8 to 128 characters")
    })
})

describe("Display name validation", () => {
    test('empty name', () => {
        expect(displayNameRule('')).toBe("You must enter your name.")
        expect(displayNameRule('   ')).toBe("You must enter your name.")
    })

    test('name at the limit', () => {
        expect(displayNameRule('a'.repeat(80))).toBe(true)
    })

    test('name over the limit', () => {
        expect(displayNameRule('a'.repeat(81))).toBe("Your name must be at most 80 characters long.")
    })
})

describe("zodRule", () => {
    test('returns true or the first issue message of the schema', () => {
        const rule = zodRule(emailSchema)

        expect(rule("a@b.co")).toBe(true)
        expect(rule("")).toBe("You must enter your email.")
        expect(rule(null)).toBe("You must enter your email.")
    })
})
