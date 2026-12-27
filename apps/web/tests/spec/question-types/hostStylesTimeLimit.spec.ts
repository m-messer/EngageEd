import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadHostStyles } from "@/question-types/hostStyles";

/*
 * F15 review finding: a host stylesheet whose `load` never fires, as on a
 * phone whose connection stalls, fails once the server's time limit for
 * loading a plugin has passed, instead of holding every installed plugin
 * for good, and the next plugin that asks links it afresh.
 */

/** The server's `PLUGIN_LOAD_TIMEOUT_MS`. */
const TIME_LIMIT_MS = 10_000;

function hostStylesheets(): HTMLLinkElement[] {
	return [...document.querySelectorAll<HTMLLinkElement>("link")].filter((link) => (link.getAttribute("href") ?? "").startsWith("/plugin-host/"));
}

describe("the host stylesheet when it never loads", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	afterEach(() => {
		vi.useRealTimers();
		document.head.innerHTML = "";
	});

	it("fails once the limit has passed, is unlinked, and is linked afresh by the next call", async () => {
		const stalling = loadHostStyles();
		const outcome = stalling.then(() => "loaded", (error: unknown) => error);
		await vi.advanceTimersByTimeAsync(TIME_LIMIT_MS);

		expect(await outcome).toBeInstanceOf(Error);
		expect(hostStylesheets()).toEqual([]);

		const retrying = loadHostStyles();
		expect(hostStylesheets()).toHaveLength(1);
		hostStylesheets()[0].dispatchEvent(new Event("load"));
		await expect(retrying).resolves.toBeUndefined();
	});
});
