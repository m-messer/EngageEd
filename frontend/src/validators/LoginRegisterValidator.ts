/**
 * Validates if  an email is present and valid.
 * @param value The email to validate
 * @param message The error message to display to the use. Default: "You must enter a valid email."
 * @return The error message if empty or invalid, otherwise true.
 */

/**
 * Checks if a password is present, or return an error if empty.
 * @param value The password string to validate.
 * @param message The error message to display to the user. Default: "You must enter your password."
 * @return An error if the string is empty, otherwise true.
 */
export function validateFieldPresent(value: any, message: string = "You must enter your email.") {
    if (value) {
        return true;
    }
    return message;
}

/**
 * Validates if the content of two fields are equal.
 * @param firstFieldText The content of the first field to test.
 * @param secondFieldText The content of the second field ot test.
 * @param message The error message to display to the user if they do not match.
 */
export function validateFieldMatch(firstFieldText: string, secondFieldText: string, message: string) {
    if (firstFieldText === secondFieldText) {
        return true
    }
    return message;
}

/**
 * Validate if the input is a valid email address.
 * @param value The text to validate.
 * @param message The error message displayed to the user. Default: "You must enter a valid email."
 */
export function validateEmail(value: any, message: string = "You must enter a valid email.") {
    const emailRegex = new RegExp(/^[a-z.-]+@[a-z.-]+\.[a-z]+$/i);

    if (!emailRegex.test(value)) {
        return message;
    }

    return true;
}

/**
 * Validates if a new password matches the required format.
 * @param password The password to validate.
 */
export function validatePasswordRequirement(password: string) {
    const regex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@.#$!%*?&])[A-Za-z\d@.#$!%*?&]{8,15}$/;

    if (!regex.test(password)) {
        return "Your password must contain an uppercase letter, a number and a symbol (@.#!%*?&), " +
            "be between 8 and 15 characters long."
    }

    return true
}