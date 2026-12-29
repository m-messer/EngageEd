import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * F15, slice host-modules (ADR-016): the styles of Vuetify's components come
 * to an installed plugin as one stylesheet under /plugin-host/, since a module
 * the browser imports natively brings no CSS. It loads only when the first
 * installed plugin does, and goes ahead of the app's own styles so that they
 * still win.
 *
 * `loadHostStyles` in src/question-types/hostStyles.ts loads it, and settles
 * once it has loaded. Found by a glob, so the spec fails on its absence
 * rather than on an import.
 */

type HostStyles = { loadHostStyles?: () => Promise<void> };

const MODULE = "../../../src/question-types/hostStyles.ts";
const modules = import.meta.glob<HostStyles>("../../../src/question-types/hostStyles.ts");

async function loadHostStyles(): Promise<() => Promise<void>> {
	const load = modules[MODULE];
	expect(load, "src/question-types/hostStyles.ts").toBeDefined();
	const loaded = await load?.();
	expect(loaded?.loadHostStyles, "its export loadHostStyles").toBeTypeOf("function");
	return loaded?.loadHostStyles ?? (async () => undefined);
}

/** The stylesheets the page links from /plugin-host/. */
function hostStylesheets(): HTMLLinkElement[] {
	return [...document.querySelectorAll<HTMLLinkElement>("link")].filter((link) => (link.getAttribute("href") ?? "").startsWith("/plugin-host/"));
}

/** The page's head as the built app leaves it: its own stylesheet, Vuetify's theme, and a style added later. */
function appHead(): void {
	document.head.innerHTML = [
		'<meta charset="UTF-8">',
		'<title>EngageEd</title>',
		'<style id="vuetify-theme-stylesheet">:root { --v-theme-primary: 0, 0, 0; }</style>',
		'<link rel="stylesheet" href="/assets/index-AbCd1234.css">',
		"<style>.lazy-page { margin: 0; }</style>",
	].join("");
}

/** Whether the promise has settled once everything already queued has run. */
async function hasSettled(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	promise.then(
		() => (settled = true),
		() => (settled = true),
	);
	await new Promise((wait) => setTimeout(wait, 0));
	return settled;
}

describe("the host stylesheet for installed plugins", () => {
	afterEach(() => {
		document.head.innerHTML = "";
		vi.resetModules();
	});

	it("is not on the page until a plugin needs it", async () => {
		appHead();
		await loadHostStyles();

		expect(hostStylesheets()).toEqual([]);
	});

	it("goes ahead of every style of the app's own, and is loaded once it has loaded", async () => {
		appHead();
		const load = await loadHostStyles();

		const loading = load();
		const [link] = hostStylesheets();
		expect(link, "a stylesheet from /plugin-host/").toBeDefined();
		expect(link.rel).toBe("stylesheet");
		expect(link.getAttribute("href")?.endsWith(".css")).toBe(true);
		expect(link.parentElement).toBe(document.head);
		for (const own of document.head.querySelectorAll('style, link[rel="stylesheet"]')) {
			if (own !== link) {
				expect(link.compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING, own.outerHTML).toBeTruthy();
			}
		}
		expect(await hasSettled(loading)).toBe(false);

		link.dispatchEvent(new Event("load"));
		await expect(loading).resolves.toBeUndefined();
	});

	it("is linked once, however many plugins ask for it at once or later", async () => {
		appHead();
		const load = await loadHostStyles();

		const loads = [load(), load(), load()];
		expect(hostStylesheets()).toHaveLength(1);
		hostStylesheets()[0].dispatchEvent(new Event("load"));
		await Promise.all(loads);

		await load();
		expect(hostStylesheets()).toHaveLength(1);
	});

	it("fails when the stylesheet does not load, so the plugin can be left out", async () => {
		appHead();
		const load = await loadHostStyles();

		const loading = load();
		const [link] = hostStylesheets();
		expect(link, "a stylesheet from /plugin-host/").toBeDefined();
		link.dispatchEvent(new Event("error"));

		await expect(loading).rejects.toBeInstanceOf(Error);
	});
});
