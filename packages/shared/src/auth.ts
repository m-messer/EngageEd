import { z } from "zod";

/** Matches the length check on `users.email`. */
export const EMAIL_MAX_LENGTH = 320;
/** Matches the length check on `users.display_name`. */
export const DISPLAY_NAME_MAX_LENGTH = 80;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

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

const PASSWORD_REQUIREMENT =
	`Your password must be between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters long ` +
	"and contain an uppercase letter, a lowercase letter, a number and a symbol.";

/** The rule for a new password. Sign-in only checks that a password was sent. */
export const newPasswordSchema = z
	.string({ error: "You must enter a password." })
	.min(1, "You must enter a password.")
	.min(PASSWORD_MIN_LENGTH, PASSWORD_REQUIREMENT)
	.max(PASSWORD_MAX_LENGTH, PASSWORD_REQUIREMENT)
	.regex(/[a-z]/, PASSWORD_REQUIREMENT)
	.regex(/[A-Z]/, PASSWORD_REQUIREMENT)
	.regex(/\d/, PASSWORD_REQUIREMENT)
	.regex(/[^A-Za-z0-9]/, PASSWORD_REQUIREMENT);

/**
 * Control characters (C0, DEL and C1, which include NUL and line breaks) and
 * the Unicode line and paragraph separators. Postgres refuses NUL in text,
 * and the rest would break the name across lines wherever it is shown.
 * Format characters such as the zero-width joiner in emoji are allowed.
 */
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/u;

export const displayNameSchema = z
	.string({ error: "You must enter your name." })
	.trim()
	.min(1, "You must enter your name.")
	.max(DISPLAY_NAME_MAX_LENGTH, `Your name must be at most ${DISPLAY_NAME_MAX_LENGTH} characters long.`)
	.refine((name) => !CONTROL_CHARACTERS.test(name), "Your name cannot contain line breaks or control characters.");

/** `POST /api/auth/register` request body. Creates the account; it does not sign in. */
export const registerRequestSchema = z.object({
	email: emailSchema,
	displayName: displayNameSchema,
	password: newPasswordSchema,
});

export type RegisterRequest = z.infer<typeof registerRequestSchema>;

/** `POST /api/auth/login` request body. */
export const loginRequestSchema = z.object({
	email: emailSchema,
	password: z
		.string({ error: "You must enter your password." })
		.min(1, "You must enter your password.")
		.max(PASSWORD_MAX_LENGTH, "Incorrect email or password."),
});

export type LoginRequest = z.infer<typeof loginRequestSchema>;

/** The signed-in instructor as the web app sees them. Never carries the password hash. */
export const authUserSchema = z.object({
	id: z.uuid(),
	email: z.string(),
	displayName: z.string(),
});

export type AuthUser = z.infer<typeof authUserSchema>;

/**
 * The 201 body of `POST /api/auth/register` and the 200 body of
 * `POST /api/auth/login` and `GET /api/auth/me`.
 */
export const authUserResponseSchema = z.object({
	user: authUserSchema,
});

export type AuthUserResponse = z.infer<typeof authUserResponseSchema>;
