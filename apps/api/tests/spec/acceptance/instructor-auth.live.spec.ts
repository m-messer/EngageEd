import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import type { Redis } from "ioredis";
import { and, eq, ilike } from "drizzle-orm";
import { users } from "@engageed/db";
import { createApp } from "../../../src/app";
import { createAuthService } from "../../../src/services/auth";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createRedisSessionStore } from "../../../src/services/sessions";
import { createRedisSignInFlowStore } from "../../../src/services/sign-in-flows";
import { createUserStore } from "../../../src/services/users";
import {
	callback,
	createFakeOidc,
	DEFAULT_LIMITS,
	signIn,
	startSignIn,
	TEST_COOKIE,
	type FakeIdentity,
} from "../../support/auth";
import { catalogColumns } from "../../support/catalog";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F3 "Instructor sign-in by single sign-on" against real
// Postgres and Valkey: a throwaway database and a key prefix of this run's
// own. Skipped when the services do not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("instructor auth acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const person = (label = "live"): FakeIdentity => {
	const id = `${label}-${randomBytes(4).toString("hex")}`;
	return { subject: id, email: `${id}@example.org`, name: "Ada Lovelace" };
};

describe.skipIf(!reachable)("instructor auth acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance:${randomBytes(4).toString("hex")}:`;
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	const connections: Redis[] = [];

	/** One API replica: its own Valkey connection, the shared database and Valkey. */
	function replica(): Express {
		const redis = createRequestRedisConnection(redisUrl, "acceptance");
		connections.push(redis);
		return createApp({
			health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
			auth: createAuthService({
				users: createUserStore(postgres.db),
				sessions: createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix }),
				flows: createRedisSignInFlowStore(redis, { keyPrefix }),
				oidc,
				limiter: createRedisRateLimiter(redis),
				limits: DEFAULT_LIMITS,
				keyPrefix,
			}),
			cookie: TEST_COOKIE,
			errors: { log: () => undefined },
		});
	}

	const me = (app: Express, cookie: string) => request(app).get("/api/auth/me").set("Cookie", cookie);
	const rowsFor = async (subject: string) =>
		postgres.db
			.select({
				id: users.id,
				oidc_issuer: users.oidcIssuer,
				oidc_subject: users.oidcSubject,
				email: users.email,
				display_name: users.displayName,
			})
			.from(users)
			.where(eq(users.oidcSubject, subject));

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		const keys = connections[0] ? await connections[0].keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await connections[0].del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit()));
		await postgres?.close();
		await database?.drop();
	});

	it("AC1/2/7: creates the instructor, refreshes them, and a logout on one replica is honoured on another", async () => {
		const [one, two] = [replica(), replica()];
		const who = person();

		const first = await signIn(one, oidc, who);
		expect(await rowsFor(who.subject)).toEqual([
			expect.objectContaining({ id: first.id, email: who.email, display_name: "Ada Lovelace" }),
		]);
		const second = await signIn(two, oidc, { ...who, name: "Ada King" });
		expect(second.id).toBe(first.id);
		expect(await rowsFor(who.subject)).toEqual([expect.objectContaining({ display_name: "Ada King" })]);

		await me(two, first.cookie).expect(200);
		await request(one).post("/api/auth/logout").set("Cookie", first.cookie).send({}).expect(204);
		await me(two, first.cookie).expect(401);
		await me(one, second.cookie).expect(200);
	});

	it("AC3: a state is single-use across replicas", async () => {
		const [one, two] = [replica(), replica()];
		const { state, flowCookie } = await startSignIn(one);
		const code = oidc.authorize(state ?? "", person());

		const results = await Promise.all([
			callback(one, { code, state: state ?? "" }, [flowCookie]),
			callback(two, { code, state: state ?? "" }, [flowCookie]),
		]);

		const locations = results.map((res) => res.headers.location).sort();
		expect(locations).toEqual(["/?signInError=failed", "/EducatorHome"]);
	});

	it("AC3: an email held by another identity is refused and nothing changes", async () => {
		const app = replica();
		const owner = person();
		await signIn(app, oidc, owner);
		const { state, flowCookie } = await startSignIn(app);
		const intruder = { subject: `intruder-${randomBytes(3).toString("hex")}`, email: String(owner.email).toUpperCase() };
		const code = oidc.authorize(state ?? "", intruder);

		const res = await callback(app, { code, state: state ?? "" }, [flowCookie]);

		expect(res.headers.location).toBe("/?signInError=email_conflict");
		expect(await rowsFor(intruder.subject)).toEqual([]);
		expect(await rowsFor(owner.subject)).toHaveLength(1);
	});
});

describe.skipIf(!reachable)("instructor auth acceptance: the migrated schema", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	it("AC6: users has no password column, and identifies an instructor by issuer and subject", async () => {
		const rows = await postgres.db
			.select({ column_name: catalogColumns.columnName, is_nullable: catalogColumns.isNullable })
			.from(catalogColumns)
			.where(and(eq(catalogColumns.tableSchema, "public"), eq(catalogColumns.tableName, "users")));
		const columns = rows.map((row) => row.column_name);

		expect(columns.filter((name) => /pass|hash|secret|salt/i.test(name))).toEqual([]);
		expect(rows).toEqual(
			expect.arrayContaining([
				{ column_name: "oidc_issuer", is_nullable: "NO" },
				{ column_name: "oidc_subject", is_nullable: "NO" },
			]),
		);
	});

	it("AC6: no table anywhere in the schema keeps a password", async () => {
		// Any column whose name contains "pass" in any case.
		const rows = await postgres.db
			.select({ table_name: catalogColumns.tableName, column_name: catalogColumns.columnName })
			.from(catalogColumns)
			.where(and(eq(catalogColumns.tableSchema, "public"), ilike(catalogColumns.columnName, "%pass%")));

		expect(rows).toEqual([]);
	});
});
