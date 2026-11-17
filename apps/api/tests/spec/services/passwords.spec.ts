import { describe, expect, it } from "vitest";
import { createPasswordHasher, OWASP_ARGON2ID } from "../../../src/services/passwords";

describe("createPasswordHasher", () => {
	const hasher = createPasswordHasher();

	it("uses argon2id with the OWASP parameters by default", async () => {
		const hash = await hasher.hash("Correct-h0rse");

		expect(OWASP_ARGON2ID).toEqual({ memoryCost: 19_456, timeCost: 2, parallelism: 1 });
		expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
		expect(hash).not.toContain("Correct-h0rse");
	});

	it("salts every hash", async () => {
		expect(await hasher.hash("same")).not.toBe(await hasher.hash("same"));
	});

	it("verifies the right password and rejects a wrong one", async () => {
		const hash = await hasher.hash("Correct-h0rse");

		expect(await hasher.verify(hash, "Correct-h0rse")).toBe(true);
		expect(await hasher.verify(hash, "correct-h0rse")).toBe(false);
	});

	it("fails closed on a malformed stored hash", async () => {
		expect(await hasher.verify("not a hash", "x")).toBe(false);
	});

	it("still does a full verification when there is no account", async () => {
		const hash = await hasher.hash("Correct-h0rse");
		// Warm up, so the dummy hash is made outside the timing.
		await hasher.verify(undefined, "x");

		const time = async (run: () => Promise<unknown>) => {
			const started = performance.now();
			for (let i = 0; i < 3; i++) {
				await run();
			}
			return performance.now() - started;
		};
		const known = await time(() => hasher.verify(hash, "wrong"));
		const unknown = await time(() => hasher.verify(undefined, "wrong"));

		expect(await hasher.verify(undefined, "Correct-h0rse")).toBe(false);
		// Same parameters, so the same order of cost; generous bounds for a busy machine.
		expect(unknown).toBeGreaterThan(known / 3);
		expect(unknown).toBeLessThan(known * 3);
	});

	it("says a hash needs redoing when its parameters differ from the hasher's", async () => {
		const cheap = createPasswordHasher({ memoryCost: 1024, timeCost: 1, parallelism: 1 });
		const oldHash = await cheap.hash("x");

		expect(hasher.needsRehash(oldHash)).toBe(true);
		expect(cheap.needsRehash(oldHash)).toBe(false);
		expect(hasher.needsRehash(await hasher.hash("x"))).toBe(false);
	});

	it("says anything that is not an argon2id hash needs redoing", () => {
		expect(hasher.needsRehash("$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaA")).toBe(true);
		expect(hasher.needsRehash("not a hash")).toBe(true);
	});
});
