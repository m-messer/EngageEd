/**
 * stores/auth.ts
 *
 * The signed-in instructor, held in plain Vue reactivity. `loaded` turns true
 * once the app knows the answer (from `/api/auth/me` or a logout); a
 * failed `/me` (network error, 503) leaves it false so the next attempt asks
 * again instead of treating the instructor as signed out for good.
 *
 * Signing in happens outside the app (single sign-on is a full-page round trip
 * through the identity provider), so the app learns about a new session only
 * from `/api/auth/me` when it loads again.
 */

import type { AuthUser } from "@engageed/shared";
import { computed, reactive } from "vue";
import { errorMessage, errorStatus, fetchCurrentUser, logout } from "@/api/auth";

export const SESSION_ENDED_MESSAGE = "Your session has ended. Please sign in again.";

interface AuthState {
	user: AuthUser | null
	loaded: boolean
	/** Why the last `/me` check failed, shown on the sign-in page with a retry. */
	loadError: string | null
	/** An informational message for the sign-in page, e.g. after the session expired. */
	notice: string | null
}

const state = reactive<AuthState>({
	user: null,
	loaded: false,
	loadError: null,
	notice: null,
});

let pending: Promise<AuthUser | null> | null = null;

/**
 * Resolves to the current instructor (or `null` when signed out), calling
 * `/api/auth/me` at most once until it succeeds. Concurrent callers share the
 * same request. Rejects, and records `loadError`, when the API cannot answer.
 */
export function loadCurrentUser(): Promise<AuthUser | null> {
	if (state.loaded) {
		return Promise.resolve(state.user);
	}
	if (!pending) {
		pending = fetchCurrentUser()
			.then((user) => {
				state.user = user;
				state.loaded = true;
				state.loadError = null;
				return user;
			})
			.catch((error: unknown) => {
				state.loadError = errorMessage(error);
				throw error;
			})
			.finally(() => {
				pending = null;
			});
	}
	return pending;
}

/** Records a known instructor without asking `/api/auth/me`. */
export function setUser(user: AuthUser) {
	state.user = user;
	state.loaded = true;
	state.loadError = null;
	state.notice = null;
}

export function clearUser(notice: string | null = null) {
	state.user = null;
	state.loaded = true;
	state.notice = notice;
}

export function clearMessages() {
	state.loadError = null;
	state.notice = null;
}

/** Logs out on the server, then forgets the instructor. A 401 means already signed out. */
export async function signOut() {
	try {
		await logout();
	} catch (error) {
		if (errorStatus(error) !== 401) {
			throw error;
		}
	}
	clearUser();
}

/** Back to the initial state. For tests. */
export function resetAuth() {
	state.user = null;
	state.loaded = false;
	state.loadError = null;
	state.notice = null;
	pending = null;
}

export function useAuth() {
	return {
		user: computed(() => state.user),
		loaded: computed(() => state.loaded),
		isSignedIn: computed(() => state.user !== null),
		loadError: computed(() => state.loadError),
		notice: computed(() => state.notice),
	};
}
