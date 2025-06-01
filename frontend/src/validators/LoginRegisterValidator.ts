import axios from "axios";

/**
 * Checks if a field is present, or return an error if empty.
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
export function validateFieldMatch(firstFieldText: any, secondFieldText: any, message: string) {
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

/**
 * Validates if the entered email is already used.
 * @param email The email to validate
 * @return true if the email is available, otherwise "This email is already in use."
 */
export async function validateEmailIsAvailable(email: string) {
    // TODO: Add API URL once created in the backend
    return  axios.post('TO_ENTER_API', {email: email}).then((response) => {
        if (!response.data.success) {
            return "This email is already in use."
        }
        return true
    }).catch((error) => {
        console.error("Error Validating email:", error)
        return "Can't reach server, please try again later."
    })
}