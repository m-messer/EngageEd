/**
 * router/navigation.ts
 *
 * What happens after every route change, in one place:
 *
 * - The document title comes from the route's `meta.title` ("Sign in –
 *   EngageEd"). A page whose title depends on data it loads (the collection
 *   page) calls `setPageTitle` again once it knows it.
 * - Focus moves to the new page's `h1`, so keyboard and screen-reader users
 *   start at the top of the page they just opened instead of on whatever was
 *   left behind. It does not move on the first load (the browser starts at
 *   the top), on a change of query or hash only, or when the new page has
 *   already put focus somewhere itself.
 */

import { nextTick } from "vue";
import { type Router, START_LOCATION } from "vue-router";

declare module "vue-router" {
	interface RouteMeta {
		/** The page's name for the document title, before " – EngageEd". */
		title?: string
	}
}

export const PRODUCT_NAME = "EngageEd";

export function pageTitle(title?: string): string {
	return title ? `${title} – ${PRODUCT_NAME}` : PRODUCT_NAME;
}

export function setPageTitle(title?: string) {
	document.title = pageTitle(title);
}

/**
 * Focuses the page's `h1`, making it programmatically focusable if the page
 * did not. Returns false when the page has no `h1`.
 */
export function focusPageHeading(): boolean {
	const heading = document.querySelector<HTMLElement>("h1");
	if (!heading) {
		return false;
	}
	if (!heading.hasAttribute("tabindex")) {
		heading.setAttribute("tabindex", "-1");
	}
	heading.focus({ preventScroll: false });
	return true;
}

export function installNavigationEffects(router: Router) {
	let focusedBefore: Element | null = null;

	router.beforeEach(() => {
		focusedBefore = document.activeElement;
	});

	router.afterEach(async (to, from, failure) => {
		if (failure) {
			return;
		}
		setPageTitle(to.meta.title);
		if (from === START_LOCATION || to.path === from.path) {
			return;
		}
		const before = focusedBefore;
		// Let the new page render (and run any focus handling of its own).
		await nextTick();
		await nextTick();
		const active = document.activeElement;
		const untouched = !active || active === document.body || active === before;
		if (untouched) {
			focusPageHeading();
		}
	});
}
