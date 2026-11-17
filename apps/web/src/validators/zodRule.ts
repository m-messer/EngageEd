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
