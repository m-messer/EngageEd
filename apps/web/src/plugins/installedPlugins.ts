/**
 * plugins/installedPlugins.ts
 *
 * Keeps the page's installed question types in step with the server's
 * (ADR-016). Every API response carries a digest of the installed list; when
 * one differs from the digest the page holds, the list is read again before
 * the response, or the error it came with, is handed on, so a page has a new
 * type's code before it shows a question of that type. Responses that arrive
 * together share one read, and the list's own response starts none.
 */

import { INSTALLED_PLUGINS_HEADER } from "@engageed/shared";
import axios from "axios";
import { catchUpWithInstalledPlugins, INSTALLED_PLUGINS_URL } from "@/question-types";

interface ResponseLike {
	headers?: Record<string, unknown>
	config?: { url?: string }
}

const HEADER = INSTALLED_PLUGINS_HEADER.toLowerCase();

async function catchUp(response: ResponseLike | undefined): Promise<void> {
	const digest = response?.headers?.[HEADER];
	if (typeof digest === "string" && response?.config?.url !== INSTALLED_PLUGINS_URL) {
		await catchUpWithInstalledPlugins(digest);
	}
}

/** Installs the response interceptor on the shared axios instance. */
export function followInstalledPlugins(): void {
	axios.interceptors.response.use(
		async (response) => {
			await catchUp(response as ResponseLike);
			return response;
		},
		async (error: unknown) => {
			await catchUp((error as { response?: ResponseLike } | null)?.response);
			throw error;
		},
	);
}
