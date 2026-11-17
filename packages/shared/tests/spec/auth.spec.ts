import { describe, expect, it } from "vitest";
import {
	authUserResponseSchema,
	DEFAULT_RETURN_TO,
	displayNameSchema,
	emailSchema,
	SIGN_IN_ERROR_MESSAGES,
	safeReturnTo,
	signInErrorSchema,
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

describe("authUserResponseSchema", () => {
	const user = { id: "3f2b8a52-8c1e-4b8e-9a63-0f6f4f0c2d11", email: "ada@example.org", displayName: "Ada" };

	it("accepts a user", () => {
		expect(authUserResponseSchema.parse({ user })).toEqual({ user });
	});

	it("strips an IdP subject if one were ever sent", () => {
		const parsed = authUserResponseSchema.parse({ user: { ...user, oidcSubject: "abc" } });

		expect(parsed.user).not.toHaveProperty("oidcSubject");
	});

	it("rejects a user without a uuid id", () => {
		expect(authUserResponseSchema.safeParse({ user: { ...user, id: "1" } }).success).toBe(false);
	});
});

describe("signInErrorSchema", () => {
	it("has a message for every code", () => {
		for (const code of signInErrorSchema.options) {
			expect(SIGN_IN_ERROR_MESSAGES[code]).toEqual(expect.any(String));
		}
	});

	it("rejects an unknown code", () => {
		expect(signInErrorSchema.safeParse("nope").success).toBe(false);
	});
});

describe("safeReturnTo", () => {
	it.each(["/EducatorHome", "/collections/abc?tab=1#top", "/"])("keeps the same-origin path %j", (path) => {
		expect(safeReturnTo(path)).toBe(path);
	});

	it.each([
		"",
		"EducatorHome",
		"//evil.example",
		"/\\evil.example",
		"/a\\b",
		"https://evil.example/",
		"javascript:alert(1)",
		"/a\nb",
		`/${"a".repeat(2048)}`,
		undefined,
		42,
		["/EducatorHome"],
	])("falls back to the educator home for %j", (value) => {
		expect(safeReturnTo(value)).toBe(DEFAULT_RETURN_TO);
	});
});
