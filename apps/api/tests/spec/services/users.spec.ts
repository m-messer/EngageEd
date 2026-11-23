import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { count, eq } from "drizzle-orm";
import { users as usersTable } from "@engageed/db";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createUserStore, EmailConflictError, type Identity, type UserStore } from "../../../src/services/users";
import { DependencyUnavailableError } from "../../../src/services/errors";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: creates and drops a throwaway database, with the same
// URL guard as the migration test.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const ISSUER = "https://idp.example.test/realms/engageed";
const SUBJECT = "0b7c4e1a-subject-of-ada";
const ada = (overrides: Partial<Identity> = {}): Identity => ({
	issuer: ISSUER,
	subject: SUBJECT,
	email: "ada@example.org",
	displayName: "Ada",
	...overrides,
});

describe("createUserStore when Postgres is unreachable", () => {
	it("throws DependencyUnavailableError from every method, without the parameters", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const users = createUserStore(postgres.db);
		try {
			for (const attempt of [
				() => users.upsertFromIdentity(ada()),
				() => users.findById("3f2b8a52-8c1e-4b8e-9a63-0f6f4f0c2d11"),
			]) {
				const error = await attempt().catch((failure: unknown) => failure);
				expect(error).toBeInstanceOf(DependencyUnavailableError);
				expect((error as DependencyUnavailableError).dependency).toBe("postgres");
				const text = JSON.stringify({ message: (error as Error).message, cause: String((error as Error).cause) });
				expect(text).not.toContain(SUBJECT);
				expect(text).not.toContain("ada@example.org");
			}
		} finally {
			await postgres.close();
		}
	});
});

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
		// Everything else belongs to an instructor and goes with them.
		await postgres.db.delete(usersTable);
	});

	const row = async (id: string) =>
		(
			await postgres.db
				.select({
					oidc_issuer: usersTable.oidcIssuer,
					oidc_subject: usersTable.oidcSubject,
					email: usersTable.email,
					display_name: usersTable.displayName,
					created_at: usersTable.createdAt,
					updated_at: usersTable.updatedAt,
				})
				.from(usersTable)
				.where(eq(usersTable.id, id))
		)[0];

	it("creates the user on first sign-in and returns only id, email and display name", async () => {
		const user = await users.upsertFromIdentity(ada());

		expect(user).toEqual({ id: expect.any(String), email: "ada@example.org", displayName: "Ada" });
		expect(await users.findById(user.id)).toEqual(user);
		expect(await row(user.id)).toMatchObject({ oidc_issuer: ISSUER, oidc_subject: SUBJECT });
	});

	it("refreshes email and display name on a later sign-in, keeping the id and moving updated_at on", async () => {
		const first = await users.upsertFromIdentity(ada());
		const before = await row(first.id);

		const second = await users.upsertFromIdentity(ada({ email: "a.lovelace@example.org", displayName: "Ada L." }));

		expect(second).toEqual({ id: first.id, email: "a.lovelace@example.org", displayName: "Ada L." });
		const after = await row(first.id);
		expect(after.created_at).toEqual(before.created_at);
		expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
		const counted = await postgres.db.select({ n: count() }).from(usersTable);
		expect(counted[0].n).toBe(1);
	});

	it("treats the same subject at another issuer as another instructor", async () => {
		const one = await users.upsertFromIdentity(ada());
		const other = await users.upsertFromIdentity(ada({ issuer: "https://other.example.test", email: "ada@other.example.test" }));

		expect(other.id).not.toBe(one.id);
	});

	it("throws EmailConflictError when another identity has the email in any case, and changes nothing", async () => {
		const owner = await users.upsertFromIdentity(ada());
		const bob = await users.upsertFromIdentity(ada({ subject: "bob", email: "bob@example.org", displayName: "Bob" }));

		await expect(users.upsertFromIdentity(ada({ subject: "mallory", email: "ADA@example.org" }))).rejects.toBeInstanceOf(
			EmailConflictError,
		);
		// An existing instructor whose provider now gives them someone else's email.
		await expect(users.upsertFromIdentity(ada({ subject: "bob", email: "ada@example.org" }))).rejects.toBeInstanceOf(
			EmailConflictError,
		);
		expect(await users.findById(owner.id)).toEqual(owner);
		expect(await users.findById(bob.id)).toEqual(bob);
	});

	it("creates one row when the same identity signs in many times at once", async () => {
		const results = await Promise.all(Array.from({ length: 10 }, (_, i) => users.upsertFromIdentity(ada({ displayName: `Ada ${i}` }))));

		expect(new Set(results.map((user) => user.id)).size).toBe(1);
		const counted = await postgres.db.select({ n: count() }).from(usersTable);
		expect(counted[0].n).toBe(1);
	});

	it("returns undefined for a malformed or unknown id", async () => {
		expect(await users.findById("not-a-uuid")).toBeUndefined();
		expect(await users.findById("3f2b8a52-8c1e-4b8e-9a63-0f6f4f0c2d11")).toBeUndefined();
	});

	it("throws an error that does not carry the subject or email when an insert fails", async () => {
		const failure = await users
			.upsertFromIdentity(ada({ displayName: "n".repeat(81) }))
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(Error);
		const error = failure as Error;
		expect(error.message).toContain("23514");
		expect(error.message).toContain("users_display_name_length");
		const everything = JSON.stringify({ ...error, message: error.message, stack: error.stack, cause: error.cause });
		expect(everything).not.toContain(SUBJECT);
		expect(everything).not.toContain("ada@example.org");
	});

	it("logs nothing itself", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const info = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			await users.upsertFromIdentity(ada());
			await users.upsertFromIdentity(ada({ subject: "other" })).catch(() => undefined);
			expect(log).not.toHaveBeenCalled();
			expect(info).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
			info.mockRestore();
		}
	});
});
