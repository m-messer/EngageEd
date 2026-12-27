/**
 * question-types/hostStyles.ts
 *
 * The styles of Vuetify's components for installed plugins (ADR-016). A
 * module the browser imports natively through the page's import map brings
 * no CSS, so the build puts the styles of every Vuetify component in one
 * stylesheet under /plugin-host/. It is linked only once the first installed
 * plugin loads, so a page with nothing installed never fetches it, and it
 * goes ahead of the app's own styles so that they still win.
 */

/** The stylesheet the web build emits under /plugin-host/; its name is fixed so that this path never changes. */
export const HOST_STYLESHEET = "/plugin-host/vuetify-components.css";

/**
 * How long the browser gives each installed plugin's files, the server's
 * `PLUGIN_LOAD_TIMEOUT_MS`: a load still under way then counts as failed, so
 * a stalled connection never holds the page.
 */
export const PLUGIN_LOAD_TIMEOUT_MS = 10_000;

let loading: Promise<void> | undefined;

/** Links the host stylesheet, once, and settles when it has loaded, failed to, or run past the time limit. */
export function loadHostStyles(): Promise<void> {
	if (loading === undefined) {
		loading = linkStylesheet();
		// A failed load is tried again by the next plugin that asks.
		loading.catch(() => {
			loading = undefined;
		});
	}
	return loading;
}

function linkStylesheet(): Promise<void> {
	return new Promise((resolve, reject) => {
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = HOST_STYLESHEET;
		const fail = () => {
			link.remove();
			reject(new Error("The styles for installed question types could not be loaded."));
		};
		const timer = setTimeout(fail, PLUGIN_LOAD_TIMEOUT_MS);
		link.addEventListener(
			"load",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
		link.addEventListener(
			"error",
			() => {
				clearTimeout(timer);
				fail();
			},
			{ once: true },
		);
		const firstStyle = document.head.querySelector('style, link[rel="stylesheet"]');
		document.head.insertBefore(link, firstStyle);
	});
}
