import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { catchRejections, createRealtime } from "../../src/realtime";
import { TEST_COOKIE, unusedAuth } from "../support/auth";
import { closedPort } from "../support/services";

// Rule 22 with Valkey down. The Redis adapter sends its commands without
// handling their failure, so an outage must not become an unhandled
// rejection (which ends the process), and close() must not wait for Valkey
// for ever.
describe("catchRejections", () => {
	it("turns a failed adapter command into a log line naming the method, not its arguments", async () => {
		const failure = () => Promise.reject(new Error("Reached the max retries per request limit"));
		const client = { publish: failure, subscribe: failure, psubscribe: failure, unsubscribe: failure, punsubscribe: failure };
		const logged: string[] = [];

		catchRejections(client as unknown as Redis, "pub", (message) => logged.push(message));

		for (const method of Object.keys(client) as (keyof typeof client)[]) {
			await expect((client[method] as (...args: unknown[]) => Promise<unknown>)("socket.io#/#session:secret#", "payload")).resolves.toBeUndefined();
		}
		expect(logged).toHaveLength(5);
		expect(logged[0]).toBe("socket.io (pub): publish failed: Reached the max retries per request limit");
		expect(logged.join("\n")).not.toMatch(/secret|payload/);
	});
});

describe("createRealtime when Valkey is unreachable", () => {
	it("broadcasts without throwing and closes within a few seconds", async () => {
		const realtime = createRealtime({
			auth: unusedAuth,
			cookie: TEST_COOKIE,
			sessions: {} as never,
			redisUrl: `redis://127.0.0.1:${await closedPort()}`,
			log: () => undefined,
		});
		const server = createServer();
		realtime.attach(server);
		try {
			expect(() => realtime.sessionChanged({
				sessionId: randomUUID(),
				status: "live",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				resultsShown: false,
				updatedAt: new Date().toISOString(),
				qa: { open: false, slot: false, perMinute: 5 },
			})).not.toThrow();

			const started = Date.now();
			await realtime.close();
			expect(Date.now() - started).toBeLessThan(3000);
		} finally {
			server.close();
		}
	});
});
