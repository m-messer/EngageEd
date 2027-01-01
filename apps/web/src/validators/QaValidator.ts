import { qaQuestionTextSchema, sessionQaSettingsSchema } from "@engageed/shared";
import { zodRule } from "./zodRule";

/** The rule for an audience question as a student types it (F18). */
export const qaQuestionRule = zodRule(qaQuestionTextSchema);

const perMinuteSchema = sessionQaSettingsSchema.shape.perMinute;

/** A number field's value as a number: blank or missing is not a number at all. */
function asNumber(value: unknown): number {
    if (typeof value === "number") {
        return value;
    }
    const text = typeof value === "string" ? value.trim() : "";
    return text === "" ? Number.NaN : Number(text);
}

/** The rule for the questions a student may ask a minute, as the instructor types it (F18). */
export function qaPerMinuteRule(value: unknown): true | string {
    return zodRule(perMinuteSchema)(asNumber(value));
}

/** The limit a field holds, or null when the rule refuses it. */
export function parsePerMinute(value: unknown): number | null {
    const parsed = perMinuteSchema.safeParse(asNumber(value));
    return parsed.success ? parsed.data : null;
}
