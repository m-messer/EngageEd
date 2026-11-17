import { z } from "zod";
import { hasBidiControls, hasControlCharacters, hasVisibleCharacter } from "./text.js";

/** Matches the length check on `users.email`. */
export const EMAIL_MAX_LENGTH = 320;
/** Matches the length check on `users.display_name`. */
export const DISPLAY_NAME_MAX_LENGTH = 80;

/**
 * An instructor's email address. Trimmed and lower-cased on parse, so the
 * value the API stores and looks up is always the normalised one.
 */
export const emailSchema = z
	.string({ error: "You must enter your email." })
	.trim()
	.toLowerCase()
	.min(1, "You must enter your email.")
	.max(EMAIL_MAX_LENGTH, "You must enter a valid email.")
	.pipe(z.email("You must enter a valid email."));

/*
 * A display name must show something, stay on one line (Postgres also refuses
 * NUL) and display in the order it is stored; see text.ts. Format characters
 * such as the zero-width joiner in emoji are allowed next to visible ones.
 */

export const displayNameSchema = z
	.string({ error: "You must enter your name." })
	.trim()
	.min(1, "You must enter your name.")
	.max(DISPLAY_NAME_MAX_LENGTH, `Your name must be at most ${DISPLAY_NAME_MAX_LENGTH} characters long.`)
	.refine((name) => !hasControlCharacters(name), "Your name cannot contain line breaks or control characters.")
	.refine((name) => !hasBidiControls(name), "Your name cannot contain text-direction control characters.")
	.refine(hasVisibleCharacter, "Your name must contain at least one visible character.");

/** The signed-in instructor as the web app sees them. Never carries the IdP subject. */
export const authUserSchema = z.object({
	id: z.uuid(),
	email: z.string(),
	displayName: z.string(),
});

export type AuthUser = z.infer<typeof authUserSchema>;

/** The 200 body of `GET /api/auth/me`. */
export const authUserResponseSchema = z.object({
	user: authUserSchema,
});

export type AuthUserResponse = z.infer<typeof authUserResponseSchema>;

/**
 * Why a single sign-on attempt failed. `GET /api/auth/callback` redirects to
 * `/?signInError=<code>` instead of answering with JSON, because the browser
 * arrived there by navigating back from the identity provider.
 */
export const signInErrorSchema = z.enum([
	"cancelled",
	"failed",
	"unavailable",
	"rate_limited",
	"email_missing",
	"email_conflict",
]);

export type SignInError = z.infer<typeof signInErrorSchema>;

/** The text the web app shows for each sign-in failure. */
export const SIGN_IN_ERROR_MESSAGES: Record<SignInError, string> = {
	cancelled: "Sign-in was cancelled.",
	failed: "We could not sign you in. Please try again.",
	unavailable: "Sign-in is unavailable right now. Please try again later.",
	rate_limited: "Too many sign-in attempts from your network. Please wait a few minutes and try again.",
	email_missing: "Your institution account did not share an email address, so we could not sign you in.",
	email_conflict: "This email address is already linked to a different institution account.",
};

/** Where a signed-in instructor lands when no (usable) return path was given. */
export const DEFAULT_RETURN_TO = "/EducatorHome";

/** Longest return path kept; anything longer falls back to `DEFAULT_RETURN_TO`. */
export const RETURN_TO_MAX_LENGTH = 2048;

/**
 * A same-origin path to send the instructor back to after signing in: it
 * starts with a single `/` and contains no backslash or control character,
 * so the browser cannot read it as another origin (`//evil`, `/\evil`).
 */
export const returnToSchema = z
	.string()
	.max(RETURN_TO_MAX_LENGTH)
	.regex(/^\/(?![/\\])/)
	.refine((path) => !/[\\\p{Cc}]/u.test(path));

/** `value` if it is a safe return path, otherwise `DEFAULT_RETURN_TO`. */
export function safeReturnTo(value: unknown): string {
	const parsed = returnToSchema.safeParse(value);
	return parsed.success ? parsed.data : DEFAULT_RETURN_TO;
}
