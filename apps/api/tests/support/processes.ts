import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { resolve } from "node:path";
import { Redis } from "ioredis";
import request from "supertest";
import { expect, vi } from "vitest";
import { loadConfig } from "../../src/config";
import { SESSION_COOKIE_NAME } from "../../src/middleware/auth";
import { createInstalledPluginStore, type InstalledPluginStore } from "../../src/services/installed-plugins";
import type { Postgres } from "../../src/services/postgres";
import { createRedisSessionStore } from "../../src/services/sessions";
import { createUserStore } from "../../src/services/users";
import type { SignedInInstructor } from "./collections";
import type { Publisher } from "./plugin-archives";
import { closedPort } from "./services";

/*
 * F15, slice servers: the API and the worker as they are deployed, each in a
 * process of its own started from its src/index.ts (ADR-016). ts-node
 * compiles them to CommonJS with the apps' own settings, as the images run
 * them, so nothing has to be built first. Only a real process shows that an
 * app reads the installed plugins at boot, follows them while it runs, and
 * stops.
 */

const appsRoot = resolve(import.meta.dirname, "../../..");

/** Long enough for several processes to compile at once on a busy machine. */
export const START_TIMEOUT_MS = 60_000;

/** Well under the periodic check's 30 seconds, so what happens within it was not the check's doing. */
export const PROMPTLY = { timeout: 15_000, interval: 100 };

/** Past the periodic check's 30 seconds, with time for the check itself. */
export const WITHIN_A_CHECK = { timeout: 45_000, interval: 250 };

export type ProcessEnd = { status: number | null; signal: NodeJS.Signals | null };

export type AppProcess = {
	/** Everything it has printed, on either stream. */
	output(): string;
	isRunning(): boolean;
	/** Waits until it has printed the text. Fails, showing what it printed, if it ends first or takes too long. */
	untilPrinted(text: string, timeoutMs?: number): Promise<void>;
	/** Sends SIGTERM and gives how it ended, killing it if it does not end in time. */
	terminate(timeoutMs?: number): Promise<ProcessEnd>;
	kill(): Promise<void>;
};

/** Starts an app with only the variables given beside the shell's own. */
export function startApp(app: "api" | "worker", env: Record<string, string>): AppProcess {
	const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", "src/index.ts"], {
		cwd: resolve(appsRoot, app),
		env: { PATH: process.env.PATH, HOME: process.env.HOME, TS_NODE_PROJECT: "tsconfig.json", ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let printed = "";
	child.stdout.setEncoding("utf8").on("data", (text: string) => (printed += text));
	child.stderr.setEncoding("utf8").on("data", (text: string) => (printed += text));
	let end: ProcessEnd | undefined;
	const ended = new Promise<ProcessEnd>((settle) => {
		child.on("close", (status, signal) => {
			end = { status, signal };
			settle(end);
		});
	});
	return {
		output: () => printed,
		isRunning: () => end === undefined,
		async untilPrinted(text, timeoutMs = START_TIMEOUT_MS) {
			// Not expect.poll, which only works inside a test: apps are also started in hooks.
			await vi.waitFor(
				() => {
					if (end === undefined) {
						expect(printed).toContain(text);
					}
				},
				{ timeout: timeoutMs, interval: 50 },
			);
			expect(printed).toContain(text);
		},
		async terminate(timeoutMs = 15_000) {
			child.kill("SIGTERM");
			const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
			const outcome = await ended;
			clearTimeout(timer);
			return outcome;
		},
		async kill() {
			child.kill("SIGKILL");
			await ended;
		},
	};
}

export type ApiProcess = AppProcess & { url: string };

/** Starts an API replica on a port of its own. It may not be listening yet. */
export async function startApi(env: Record<string, string>): Promise<ApiProcess> {
	const port = await closedPort();
	return { ...startApp("api", { PORT: String(port), ...env }), url: `http://127.0.0.1:${port}` };
}

/** The status of a replica's health report, or undefined while nothing answers. */
async function healthStatus({ url }: ApiProcess): Promise<number | undefined> {
	try {
		return (await request(url).get("/health").timeout(3000)).status;
	} catch {
		return undefined;
	}
}

/** Waits until a replica reports on its health, well or not, and gives the status. */
export async function untilListening(api: ApiProcess, timeoutMs = START_TIMEOUT_MS): Promise<number> {
	let status: number | undefined;
	await vi.waitFor(
		async () => {
			status = await healthStatus(api);
			if (api.isRunning()) {
				expect(status, `it is not listening yet: ${api.output()}`).toBeDefined();
			}
		},
		{ timeout: timeoutMs, interval: 100 },
	);
	expect(status, `it ended: ${api.output()}`).toBeDefined();
	return status as number;
}

/** The test Valkey's address with a logical database of a spec's own, so its queues have no other consumer. Announcements cross databases. */
export function valkeyDatabase(redisUrl: string, index: number): string {
	const url = new URL(redisUrl);
	url.pathname = `/${index}`;
	return url.toString();
}

/** Signs a new instructor in, as the callback of a sign-in leaves Valkey and Postgres, since no identity provider runs here. */
export async function signInDirectly(postgres: Postgres, redis: Redis, name: string): Promise<SignedInInstructor> {
	const subject = `${name.toLowerCase()}-${randomUUID()}`;
	const { id } = await createUserStore(postgres.db).upsertFromIdentity({
		issuer: "https://idp.example.test",
		subject,
		email: `${subject}@example.org`,
		displayName: name,
	});
	const session = await createRedisSessionStore(redis, { ttlSeconds: 3600 }).create({ userId: id });
	return { id, cookie: `${SESSION_COOKIE_NAME}=${session.id}` };
}

/** The store the install command uses. Without a Valkey connection its announcements are lost. */
export function pluginStore(postgres: Postgres, publisher: Publisher, redis?: Redis): InstalledPluginStore {
	return createInstalledPluginStore(postgres.db, {
		config: { ...loadConfig({}), pluginTrustedKeys: [publisher.trustedKey] },
		redis: redis ?? { publish: () => Promise.reject(new Error("Valkey is out of reach.")) },
	});
}

/** One field of a line of CLIENT LIST, which is words of a name, an equals sign and a value. */
function clientField(line: string, name: string): string | undefined {
	return line
		.split(" ")
		.find((word) => word.startsWith(`${name}=`))
		?.slice(name.length + 1);
}

/** The ids of the subscribed connections in one of Valkey's logical databases. */
export async function subscribers(redis: Redis, database: number): Promise<string[]> {
	const lines = ((await redis.client("LIST")) as string).split("\n");
	return lines
		.filter((line) => clientField(line, "db") === String(database) && Number(clientField(line, "sub")) > 0)
		.map((line) => clientField(line, "id") ?? "");
}

/** What Valkey is told from now on, as the logical database it was told in and the words of each command. */
export async function watchCommands(redisUrl: string): Promise<{ commands: { database: string; words: string[] }[]; stop: () => void }> {
	const redis = new Redis(redisUrl);
	const monitor = await redis.monitor();
	const commands: { database: string; words: string[] }[] = [];
	monitor.on("monitor", (_time: string, words: string[], _source: string, database: string) => commands.push({ database, words }));
	return {
		commands,
		stop: () => {
			monitor.disconnect();
			redis.disconnect();
		},
	};
}

export type StuckPostgres = {
	url: string;
	/** How many connections it has been asked for. */
	connections(): number;
	close(): Promise<void>;
};

/** AuthenticationOk, then ReadyForQuery with no transaction open: all a client waits for before its first query. */
const LETS_ANYONE_IN = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);

/**
 * A Postgres that takes connections and then stops answering: either at
 * once, or only when it is asked something.
 */
export async function stuckPostgres(when: "on_connecting" | "on_querying"): Promise<StuckPostgres> {
	const sockets = new Set<Socket>();
	let connections = 0;
	const server = createServer((socket) => {
		connections += 1;
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => undefined);
		socket.resume();
		if (when === "on_querying") {
			socket.once("data", () => socket.write(LETS_ANYONE_IN));
		}
	});
	await new Promise<void>((settle) => server.listen(0, "127.0.0.1", settle));
	const { port } = server.address() as AddressInfo;
	return {
		url: `postgres://engageed:engageed@127.0.0.1:${port}/engageed`,
		connections: () => connections,
		close: () =>
			new Promise((settle) => {
				for (const socket of sockets) {
					socket.destroy();
				}
				server.close(() => settle());
			}),
	};
}
