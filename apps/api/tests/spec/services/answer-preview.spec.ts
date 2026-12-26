import { describe, expect, it } from "vitest";
import type { Redis } from "ioredis";
import { CheckerRejectedError, createCheckerFacade, type Checker, type CheckerFacade } from "@engageed/checkers";
import { PREVIEW_LATEX_MAX_LENGTH, UNREADABLE_ANSWER, UNSUPPORTED_ANSWER } from "@engageed/shared";
import { createPreviewCache, parseCached } from "../../../src/services/answer-preview";
import { brokenRedis, createPreviewFacade } from "../../support/previews";

// The cache and the checker call behind a preview, without Postgres: the
// service's lookup of the question on screen is covered by the acceptance spec.
const target = { type: "io.github.m-messer.engageed.maths-expression", settings: {} } as Parameters<ReturnType<typeof createPreviewCache>["read"]>[1];
const SESSION = "11111111-1111-4111-8111-111111111111";

/** A Valkey connection that keeps what it is given, as far as the cache uses it. */
function memoryRedis(initial: Record<string, string> = {}) {
	const store = new Map(Object.entries(initial));
	const redis = {
		get: (key: string) => Promise.resolve(store.get(key) ?? null),
		set: (key: string, value: string) => {
			store.set(key, value);
			return Promise.resolve("OK");
		},
	} as unknown as Redis;
	return { redis, store };
}

function facadeRejecting(options: { unsupportedForm?: boolean }): CheckerFacade {
	const checker = {
		check: () => Promise.reject(new CheckerRejectedError("no")),
		equivalent: () => Promise.reject(new CheckerRejectedError("no")),
		preview: () => Promise.reject(new CheckerRejectedError("no", options)),
	} as unknown as Checker<unknown>;
	return createCheckerFacade({ checkers: { "io.github.m-messer.engageed.maths-expression": checker }, timeoutMs: 1000, log: () => undefined });
}

describe("parseCached", () => {
	it("keeps a stored read and a stored unreadable outcome", () => {
		expect(parseCached(JSON.stringify({ status: "read", latex: "x" }))).toEqual({ status: "read", latex: "x" });
		expect(parseCached(JSON.stringify({ status: "unreadable", reason: UNREADABLE_ANSWER }))).toEqual({
			status: "unreadable",
			reason: UNREADABLE_ANSWER,
		});
	});

	it("treats nothing, a corrupt value, a value the schema refuses and a cached unchecked as misses", () => {
		expect(parseCached(null)).toBeUndefined();
		expect(parseCached("{not json")).toBeUndefined();
		expect(parseCached(JSON.stringify({ status: "read", latex: "" }))).toBeUndefined();
		expect(parseCached(JSON.stringify({ status: "unchecked" }))).toBeUndefined();
	});
});

describe("the preview cache", () => {
	it("answers unchecked, and stores nothing, for a read-back longer than the contract allows", async () => {
		const { redis, store } = memoryRedis();
		const previews = createPreviewFacade();
		previews.use({ "io.github.m-messer.engageed.maths-expression": { mode: "answer", previews: { x: "y".repeat(PREVIEW_LATEX_MAX_LENGTH + 1) } } });
		const cache = createPreviewCache({ checkers: previews.facade, redis });

		expect(await cache.read(SESSION, target, "x")).toEqual({ status: "unchecked" });
		expect(store.size).toBe(0);
	});

	it("answers a rejection the checker marked as an unsupported form with UNSUPPORTED_ANSWER, and caches it", async () => {
		const { redis, store } = memoryRedis();
		const cache = createPreviewCache({ checkers: facadeRejecting({ unsupportedForm: true }), redis });

		expect(await cache.read(SESSION, target, "x")).toEqual({ status: "unreadable", reason: UNSUPPORTED_ANSWER });
		expect(store.size).toBe(1);
	});

	it("answers any other rejection with UNREADABLE_ANSWER", async () => {
		const { redis } = memoryRedis();
		const cache = createPreviewCache({ checkers: facadeRejecting({}), redis });

		expect(await cache.read(SESSION, target, "x")).toEqual({ status: "unreadable", reason: UNREADABLE_ANSWER });
	});

	it("logs a cache that cannot be read or written, naming neither the key nor the LaTeX", async () => {
		const messages: string[] = [];
		const latex = "secret\\latex";
		const cache = createPreviewCache({ checkers: createPreviewFacade().facade, redis: brokenRedis(), log: (message) => messages.push(message) });

		expect(await cache.read(SESSION, target, latex)).toEqual({ status: "read", latex });

		expect(messages).toHaveLength(2);
		for (const message of messages) {
			expect(message).not.toContain("engageed:preview");
			expect(message).not.toContain(latex);
			expect(message).not.toContain(SESSION);
		}
	});

	it("keys the cache by session", async () => {
		const { redis, store } = memoryRedis();
		const cache = createPreviewCache({ checkers: createPreviewFacade().facade, redis });

		await cache.read(SESSION, target, "x");
		await cache.read("22222222-2222-4222-8222-222222222222", target, "x");

		expect(store.size).toBe(2);
	});
});
