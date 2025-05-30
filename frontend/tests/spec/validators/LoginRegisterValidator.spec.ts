import { expect, test } from "vitest";
import {validateEmail} from "../../../src/validators/LoginRegisterValidator";

test('empty email', () => {
    expect(validateEmail("")).toBe("You must enter your email.")
})

test('invalid email', () => {
    expect(validateEmail("test")).toBe("You must enter a valid email.")
})

test('valid email', () => {
    expect(validateEmail("test@test.com")).toBe(true)
})