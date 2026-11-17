import { describe, expect, it } from "vitest";
import {
	authUserResponseSchema,
	displayNameSchema,
	emailSchema,
	loginRequestSchema,
	newPasswordSchema,
	registerRequestSchema,
} from "../../src/auth.js";

const firstMessage = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
	result.error?.issues[0]?.message;

describe("emailSchema", () => {
	it("trims and lower-cases the address", () => {
		expect(emailSchema.parse("  Ada@Example.ORG ")).toBe("ada@example.org");
	});

	it("asks for an email when it is empty or only spaces", () => {
		expect(firstMessage(emailSchema.safeParse(""))).toBe("You must enter your email.");
		expect(firstMessage(emailSchema.safeParse("   "))).toBe("You must enter your email.");
	});

	it("asks for an email when it is missing", () => {
		expect(firstMessage(emailSchema.safeParse(undefined))).toBe("You must enter your email.");
	});

	it.each(["a\u0000b@example.org", "a@exa\u0007mple.org", "ada@example.org\u0000", "a​@example.org"])(
		"rejects an address with a control or invisible character: %j",
		(email) => {
			expect(emailSchema.safeParse(email).success).toBe(false);
		},
	);

	it("rejects something that is not an address", () => {
		expect(firstMessage(emailSchema.safeParse("ada"))).toBe("You must enter a valid email.");
	});

	it("rejects an address longer than 320 characters", () => {
		const long = `${"a".repeat(309)}@example.org`;

		expect(long).toHaveLength(321);
		expect(emailSchema.safeParse(long).success).toBe(false);
	});
});

describe("newPasswordSchema", () => {
	it("accepts a password with every kind of character", () => {
		expect(newPasswordSchema.safeParse("Correct-h0rse").success).toBe(true);
	});

	it.each([
		["too short", "Ab1!xyz"],
		["no uppercase letter", "abcdef1!"],
		["no lowercase letter", "ABCDEF1!"],
		["no number", "Abcdefg!"],
		["no symbol", "Abcdefg1"],
		["too long", `Ab1!${"x".repeat(125)}`],
	])("rejects a password with %s", (_case, password) => {
		expect(firstMessage(newPasswordSchema.safeParse(password))).toMatch(/^Your password must be between 8 and 128/);
	});

	it("asks for a password when it is empty", () => {
		expect(firstMessage(newPasswordSchema.safeParse(""))).toBe("You must enter a password.");
	});

	it("does not trim, so spaces count as characters", () => {
		expect(newPasswordSchema.parse(" Ab1!xyz ")).toBe(" Ab1!xyz ");
	});
});

describe("displayNameSchema", () => {
	it("trims the name", () => {
		expect(displayNameSchema.parse("  Ada Lovelace ")).toBe("Ada Lovelace");
	});

	it("asks for a name when it is empty or only spaces", () => {
		expect(firstMessage(displayNameSchema.safeParse("  "))).toBe("You must enter your name.");
	});

	it.each([
		["NUL", "A\u0000B"],
		["a bell", "A\u0007B"],
		["a newline", "Ada\nLovelace"],
		["a tab", "Ada\tLovelace"],
		["DEL", "A\u007fB"],
		["a C1 control", "A\u0085B"],
		["a line separator", "A\u2028B"],
	])("rejects a name containing %s", (_case, name) => {
		expect(firstMessage(displayNameSchema.safeParse(name))).toBe(
			"Your name cannot contain line breaks or control characters.",
		);
	});

	it("allows accents, other scripts and emoji built with a zero-width joiner", () => {
		for (const name of ["Zoë Ó Briain", "李小龍", "Sam 👩‍💻"]) {
			expect(displayNameSchema.safeParse(name).success, name).toBe(true);
		}
	});

	it("rejects a name longer than 80 characters", () => {
		expect(displayNameSchema.safeParse("n".repeat(80)).success).toBe(true);
		expect(displayNameSchema.safeParse("n".repeat(81)).success).toBe(false);
	});
});

describe("registerRequestSchema", () => {
	it("normalises a valid request", () => {
		expect(
			registerRequestSchema.parse({
				email: " Ada@Example.org",
				displayName: " Ada ",
				password: "Correct-h0rse",
			}),
		).toEqual({ email: "ada@example.org", displayName: "Ada", password: "Correct-h0rse" });
	});

	it("drops unknown fields", () => {
		const parsed = registerRequestSchema.parse({
			email: "ada@example.org",
			displayName: "Ada",
			password: "Correct-h0rse",
			isAdmin: true,
		});

		expect(parsed).not.toHaveProperty("isAdmin");
	});
});

describe("loginRequestSchema", () => {
	it("does not apply the new-password rules", () => {
		expect(loginRequestSchema.safeParse({ email: "ada@example.org", password: "x" }).success).toBe(true);
	});

	it("asks for the password when it is empty", () => {
		expect(firstMessage(loginRequestSchema.safeParse({ email: "ada@example.org", password: "" }))).toBe(
			"You must enter your password.",
		);
	});

	it("answers an over-long password like a wrong one", () => {
		const result = loginRequestSchema.safeParse({ email: "ada@example.org", password: "x".repeat(129) });

		expect(firstMessage(result)).toBe("Incorrect email or password.");
	});
});

describe("authUserResponseSchema", () => {
	const user = { id: "3f2b8a52-8c1e-4b8e-9a63-0f6f4f0c2d11", email: "ada@example.org", displayName: "Ada" };

	it("accepts a user", () => {
		expect(authUserResponseSchema.parse({ user })).toEqual({ user });
	});

	it("strips a password hash if one were ever sent", () => {
		const parsed = authUserResponseSchema.parse({ user: { ...user, passwordHash: "$argon2id$..." } });

		expect(parsed.user).not.toHaveProperty("passwordHash");
	});

	it("rejects a user without a uuid id", () => {
		expect(authUserResponseSchema.safeParse({ user: { ...user, id: "1" } }).success).toBe(false);
	});
});
