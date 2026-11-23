import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { Client } from "pg";
import { Redis } from "ioredis";
import { loadConfig } from "../../src/config";
import { runMigrations } from "../../src/db/migrate";

/**
 * Integration tests run against real services when they answer and are
 * skipped when they do not, unless REQUIRE_TEST_SERVICES=1 (set by
 * `npm run test:integration`), which turns a missing service into a failure.
 */
export const servicesRequired = process.env.REQUIRE_TEST_SERVICES === "1";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The Postgres server the database tests may create and drop databases on.
 * TEST_DATABASE_URL is used as given. Otherwise DATABASE_URL (or the compose
 * default) is used only if it points at this machine, so a shell that has a
 * real DATABASE_URL exported cannot send `drop database` to that server.
 */
export function resolveTestDatabaseUrl(
	env: NodeJS.ProcessEnv = process.env,
): { url: string } | { url: undefined; reason: string } {
	if (env.TEST_DATABASE_URL) {
		return { url: env.TEST_DATABASE_URL };
	}
	const fallback = loadConfig(env).databaseUrl;
	const host = new URL(fallback).hostname;
	if (LOCAL_HOSTS.has(host)) {
		return { url: fallback };
	}
	return {
		url: undefined,
		reason: `DATABASE_URL points at ${host}, not this machine; set TEST_DATABASE_URL to use it`,
	};
}

/** The Valkey the probe tests ping: TEST_REDIS_URL, else REDIS_URL, else the compose default. */
export function resolveTestRedisUrl(env: NodeJS.ProcessEnv = process.env): string {
	return env.TEST_REDIS_URL ?? loadConfig(env).redisUrl;
}

export async function postgresAnswers(url: string): Promise<boolean> {
	const client = new Client({ connectionString: url, connectionTimeoutMillis: 1500 });
	// A failed connection can also emit; without a listener that would throw.
	client.on("error", () => undefined);
	try {
		await client.connect();
		// A bare round trip to the server, before any database of ours exists to query through Drizzle.
		await client.query("select 1");
		return true;
	} catch {
		return false;
	} finally {
		await client.end().catch(() => undefined);
	}
}

export async function redisAnswers(url: string): Promise<boolean> {
	const client = new Redis(url, {
		lazyConnect: true,
		connectTimeout: 1500,
		maxRetriesPerRequest: 0,
		retryStrategy: () => null,
	});
	client.on("error", () => undefined);
	try {
		await client.connect();
		await client.ping();
		return true;
	} catch {
		return false;
	} finally {
		client.disconnect();
	}
}

function listen(server: Server): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			resolve(typeof address === "object" && address ? address.port : 0);
		});
	});
}

/** A port on 127.0.0.1 that nothing listens on: connecting to it is refused. */
export async function closedPort(): Promise<number> {
	const server = createServer();
	const port = await listen(server);
	await new Promise((resolve) => server.close(resolve));
	return port;
}

/**
 * A server on 127.0.0.1 that accepts connections and never says anything:
 * the "accepts connections and stops answering" failure.
 */
export async function silentServer(): Promise<{ port: number; close: () => Promise<void> }> {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => undefined);
	});
	const port = await listen(server);
	return {
		port,
		close: () =>
			new Promise((resolve) => {
				for (const socket of sockets) {
					socket.destroy();
				}
				server.close(() => resolve());
			}),
	};
}

/**
 * Creates a throwaway database on the test Postgres server (`serverUrl`, from
 * `resolveTestDatabaseUrl`) with every migration applied. Drop it with `drop`.
 */
export async function createMigratedTestDatabase(
	serverUrl: string,
): Promise<{ url: string; drop: () => Promise<void> }> {
	// Creating and dropping a database has no Drizzle builder, and runs on the
	// server rather than in a database of ours, so these two stay statements.
	const onServer = async (sql: string) => {
		const client = new Client({ connectionString: serverUrl });
		await client.connect();
		try {
			await client.query(sql);
		} finally {
			await client.end();
		}
	};
	const name = `engageed_test_${randomBytes(6).toString("hex")}`;
	await onServer(`create database ${name}`);
	const url = new URL(serverUrl);
	url.pathname = `/${name}`;
	await runMigrations(url.toString());
	return {
		url: url.toString(),
		drop: () => onServer(`drop database if exists ${name} with (force)`),
	};
}
