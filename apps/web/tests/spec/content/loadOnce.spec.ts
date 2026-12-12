import { describe, expect, test, vi } from "vitest";
import { loadOnce } from "../../../src/content/loadOnce";
import { deferred } from "../../utils";

// The host kit's chunks load through loadOnce, so a student's preload on
// joining and a component's first render never fetch the same chunk twice.

describe("loadOnce", () => {
	test("runs the loader once for callers at the same time and after, sharing its result", async () => {
		const held = deferred<string>();
		const load = vi.fn(() => held.promise);
		const once = loadOnce(load);

		const first = once();
		const second = once();
		held.resolve("loaded");

		await expect(first).resolves.toBe("loaded");
		await expect(second).resolves.toBe("loaded");
		await expect(once()).resolves.toBe("loaded");
		expect(load).toHaveBeenCalledTimes(1);
	});

	test("forgets a failed load, so the next caller tries again", async () => {
		const load = vi.fn<() => Promise<string>>()
			.mockRejectedValueOnce(new Error("Failed to fetch dynamically imported module"))
			.mockResolvedValueOnce("loaded");
		const once = loadOnce(load);

		await expect(once()).rejects.toThrow("Failed to fetch");
		await expect(once()).resolves.toBe("loaded");
		expect(load).toHaveBeenCalledTimes(2);
	});
});
