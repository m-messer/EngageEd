import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createUserStore, EmailTakenError, type UserStore } from "../../../src/services/users";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: creates and drops a throwaway database, with the same
// URL guard as the migration test.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const HASH = "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2g";

describe.runIf(servicesRequired && !reachable)("user store (database required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

describe.skipIf(!reachable)("createUserStore against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let users: UserStore;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		users = createUserStore(postgres.db);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await postgres.db.$client.query("truncate users cascade");
	});

	it("creates a user and returns it without the hash", async () => {
		const user = await users.create({ email: "ada@example.org", displayName: "Ada", passwordHash: HASH });

		expect(user).toEqual({ id: expect.any(String), email: "ada@example.org", displayName: "Ada" });
		expect(await users.findById(user.id)).toEqual(user);
	});

	it("finds credentials case-insensitively", async () => {
		const user = await users.create({ email: "Ada@Example.org", displayName: "Ada", passwordHash: HASH });

		expect(await users.findCredentialsByEmail("ada@EXAMPLE.org")).toEqual({ ...user, passwordHash: HASH });
		expect(await users.findCredentialsByEmail("nobody@example.org")).toBeUndefined();
	});

	it("throws EmailTakenError for the same email in another case", async () => {
		await users.create({ email: "ada@example.org", displayName: "Ada", passwordHash: HASH });

		await expect(
			users.create({ email: "ADA@example.org", displayName: "Ada", passwordHash: HASH }),
		).rejects.toBeInstanceOf(EmailTakenError);
	});

	it("lets exactly one of many concurrent registrations of one email succeed", async () => {
		const attempts = await Promise.allSettled(
			Array.from({ length: 10 }, (_, i) =>
				users.create({ email: i % 2 ? "race@example.org" : "RACE@example.org", displayName: `R${i}`, passwordHash: HASH }),
			),
		);

		expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
		const rejected = attempts.filter((attempt) => attempt.status === "rejected");
		expect(rejected).toHaveLength(9);
		for (const attempt of rejected) {
			expect((attempt as PromiseRejectedResult).reason).toBeInstanceOf(EmailTakenError);
		}
	});

	it("returns undefined for a malformed or unknown id", async () => {
		expect(await users.findById("not-a-uuid")).toBeUndefined();
		expect(await users.findById("3f2b8a52-8c1e-4b8e-9a63-0f6f4f0c2d11")).toBeUndefined();
	});

	it("throws an error that does not carry the hash or email when an insert fails", async () => {
		const failure = await users
			.create({ email: "ada@example.org", displayName: "n".repeat(81), passwordHash: HASH })
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(Error);
		const error = failure as Error;
		expect(error.message).toContain("23514");
		expect(error.message).toContain("users_display_name_length");
		const everything = JSON.stringify({ ...error, message: error.message, stack: error.stack, cause: error.cause });
		expect(everything).not.toContain(HASH);
		expect(everything).not.toContain("argon2id");
		expect(everything).not.toContain("ada@example.org");
	});

	it("logs nothing itself", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const info = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			await users.create({ email: "ada@example.org", displayName: "Ada", passwordHash: HASH });
			await users.create({ email: "ada@example.org", displayName: "Ada", passwordHash: HASH }).catch(() => undefined);
			expect(log).not.toHaveBeenCalled();
			expect(info).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
			info.mockRestore();
		}
	});
});
