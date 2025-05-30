/**
 * Validates if  an email is present and valid.
 * @param value The email to validate
 * @return The error message if empty or invalid, otherwise true.
 */
export function validateEmail(value: any) {
    if (!value) {
        return "You must enter your email.";
    }

    const emailRegex = new RegExp(/^[a-z.-]+@[a-z.-]+\.[a-z]+$/i);

    if (!emailRegex.test(value)) {
        return "You must enter a valid email.";
    }

    return true;
}

export function validateEmailMatch(firstEmailText: string, secondEmailText: string) {
    if (firstEmailText === secondEmailText) {
        return true
    }
    return "Your email address must match."
}

/**
 * Checks if a password is present, or return an error if empty.
 * @param value The password string to validate.
 * @return An error if the string is empty, otherwise true.
 */
export function validatePasswordPresent(value: string) {
    if (value) {
        return true;
    }
    return "You must enter your password.";
}

export function validatePasswordMatch(firstPasswordText: string, secondPasswordText: string) {
    if (firstPasswordText === secondPasswordText) {
        return true
    }
    return "Your password does not match."
}

export function validatePasswordRequirement(password: string) {
    const regex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@.#$!%*?&])[A-Za-z\d@.#$!%*?&]{8,15}$/;

    if (!regex.test(password)) {
        return "Your password must contain an uppercase letter, a number and a symbol (@.#!%*?&), " +
            "be between 8 and 15 characters long."
    }

    return true
}