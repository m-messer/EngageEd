/**
 * router/guard.ts
 *
 * Pages opt in with `definePage({ meta: { requiresAuth: true } })` (instructor
 * pages) or `guestOnly: true` (the sign-in page). Pages with neither, such as
 * the student pages to come, never trigger a session check.
 */

import { safeReturnTo } from "@engageed/shared";
import type { Router } from "vue-router";
import { installUnauthorizedInterceptor } from "@/api/auth";
import { clearUser, loadCurrentUser, SESSION_ENDED_MESSAGE, useAuth } from "@/stores/auth";

declare module "vue-router" {
	interface RouteMeta {
		/** Only a signed-in instructor may open this page. */
		requiresAuth?: boolean
		/** A signed-in instructor is sent on to `returnTo`, or else their home page. */
		guestOnly?: boolean
	}
}

export const SIGN_IN_PATH = "/";
/**
 * The sign-in page's query parameter naming the page to return to after
 * signing in. Always read it through `safeReturnTo`.
 */
export const RETURN_TO_QUERY = "returnTo";

/** The sign-in page, remembering `returnTo` (a path in this app) for after sign-in. */
function signInRoute(returnTo?: string) {
	return { path: SIGN_IN_PATH, query: returnTo ? { [RETURN_TO_QUERY]: returnTo } : {} };
}

export function installAuthGuard(router: Router) {
	const { isSignedIn, loadError } = useAuth();

	router.beforeEach(async (to) => {
		const requiresAuth = to.meta.requiresAuth === true;
		const guestOnly = to.meta.guestOnly === true;
		if (!requiresAuth && !guestOnly) {
			return true;
		}
		// The sign-in page after a failed check: it shows the failure and a "Try
		// again" button, so do not hit /me again (and replace the message) on the
		// redirect that brought the visitor here.
		if (guestOnly && loadError.value) {
			return true;
		}

		let user;
		try {
			user = await loadCurrentUser();
		} catch {
			// The API could not answer. The store keeps the message and the sign-in
			// page shows it with a retry; nothing is cached as "signed out".
			return requiresAuth ? signInRoute(to.fullPath) : true;
		}

		if (requiresAuth && !user) {
			return signInRoute(to.fullPath);
		}
		if (guestOnly && user) {
			return safeReturnTo(to.query[RETURN_TO_QUERY]);
		}
		return true;
	});

	installUnauthorizedInterceptor(() => {
		if (!isSignedIn.value) {
			return;
		}
		clearUser(SESSION_ENDED_MESSAGE);
		const current = router.currentRoute.value;
		void router.replace(signInRoute(current.meta.requiresAuth ? current.fullPath : undefined));
	});
}
