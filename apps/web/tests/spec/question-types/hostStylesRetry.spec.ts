import { afterEach, describe, expect, it } from "vitest";
import { loadHostStyles } from "@/question-types/hostStyles";

/*
 * F15, slice host-modules: a host stylesheet that failed to load once, say
 * on a dropped connection, is tried again by the next plugin that asks,
 * rather than leaving every installed plugin out until the page reloads.
 */

function hostStylesheets(): HTMLLinkElement[] {
	return [...document.querySelectorAll<HTMLLinkElement>("link")].filter((link) => (link.getAttribute("href") ?? "").startsWith("/plugin-host/"));
}

describe("the host stylesheet after a failed load", () => {
	afterEach(() => {
		document.head.innerHTML = "";
	});

	it("is linked afresh by the next call, and the failed link is gone", async () => {
		const failing = loadHostStyles();
		hostStylesheets()[0].dispatchEvent(new Event("error"));
		await expect(failing).rejects.toBeInstanceOf(Error);
		expect(hostStylesheets()).toEqual([]);

		const retrying = loadHostStyles();
		expect(hostStylesheets()).toHaveLength(1);
		hostStylesheets()[0].dispatchEvent(new Event("load"));
		await expect(retrying).resolves.toBeUndefined();
	});
});
