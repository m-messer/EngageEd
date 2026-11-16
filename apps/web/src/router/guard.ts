/**
 * router/guard.ts
 *
 * Pages opt in with `definePage({ meta: { requiresAuth: true } })` (instructor
 * pages) or `guestOnly: true` (the sign-in page). Pages with neither, such as
 * the student pages to come, never trigger a session check.
 */

import type { Router } from "vue-router";
import { installUnauthorizedInterceptor } from "@/api/auth";
import { clearUser, loadCurrentUser, SESSION_ENDED_MESSAGE, useAuth } from "@/stores/auth";

declare module "vue-router" {
	interface RouteMeta {
		/** Only a signed-in instructor may open this page. */
		requiresAuth?: boolean
		/** A signed-in instructor is sent on to their home page. */
		guestOnly?: boolean
	}
}

export const SIGN_IN_PATH = "/";
export const INSTRUCTOR_HOME_PATH = "/EducatorHome";

/**
 * The `redirect` query value if it is a path inside this app, else `undefined`,
 * so a crafted link cannot send the instructor to another site after login.
 */
export function safeRedirect(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
		return undefined;
	}
	return value;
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
			return requiresAuth ? { path: SIGN_IN_PATH, query: { redirect: to.fullPath } } : true;
		}

		if (requiresAuth && !user) {
			return { path: SIGN_IN_PATH, query: { redirect: to.fullPath } };
		}
		if (guestOnly && user) {
			return INSTRUCTOR_HOME_PATH;
		}
		return true;
	});

	installUnauthorizedInterceptor(() => {
		if (!isSignedIn.value) {
			return;
		}
		clearUser(SESSION_ENDED_MESSAGE);
		const current = router.currentRoute.value;
		const redirect = current.meta.requiresAuth ? current.fullPath : undefined;
		void router.replace({ path: SIGN_IN_PATH, query: redirect ? { redirect } : {} });
	});
}
