import {
    displayNameSchema,
    emailSchema,
    loginRequestSchema,
    newPasswordSchema,
    PASSWORD_MAX_LENGTH,
    PASSWORD_MIN_LENGTH,
} from "@engageed/shared";

/** A Vuetify field rule: `true` when valid, otherwise the message to show. */
export type ValidationRule = (value: unknown) => true | string;

/** The part of a zod schema a rule needs, so the web app does not depend on zod directly. */
interface SafeParser {
    safeParse(value: unknown): { success: true } | { success: false, error: { issues: ReadonlyArray<{ message: string }> } }
}

/**
 * Turns a shared zod schema into a Vuetify rule, so the form checks exactly
 * what the API checks. A missing value is treated as an empty string.
 * @param schema The shared schema for the field.
 * @return A rule returning true, or the schema's first issue message.
 */
export function zodRule(schema: SafeParser): ValidationRule {
    return (value: unknown) => {
        const result = schema.safeParse(value ?? "");
        if (result.success) {
            return true;
        }
        return result.error.issues[0]?.message ?? "This value is not valid.";
    };
}

/** The rule for an instructor's email, on both sign-in and registration. */
export const emailRule = zodRule(emailSchema);

/** The rule for the password typed at sign-in: present and not absurdly long. */
export const loginPasswordRule = zodRule(loginRequestSchema.shape.password);

/** The rule for a new password at registration. */
export const newPasswordRule = zodRule(newPasswordSchema);

/** The rule for an instructor's display name. */
export const displayNameRule = zodRule(displayNameSchema);

/** Shown next to the new-password field before the instructor types, built from the shared limits. */
export const PASSWORD_HINT =
    `Use ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters, including an uppercase letter, ` +
    "a lowercase letter, a number and a symbol.";

/**
 * Checks if a field is present, or return an error if empty.
 * @param value The password string to validate.
 * @param message The error message to display to the user. Default: "You must enter your email."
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
