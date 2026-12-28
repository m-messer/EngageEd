import type { RequestHandler } from "express";
import { INSTALLED_PLUGINS_HEADER } from "@engageed/shared";

/**
 * Sets the digest of the installed plugins on a response before anything
 * can answer it, so a 401, a 415 or an error carries it too (ADR-016).
 * `digest` is asked for each request, within the request's set of plugins.
 */
export function advertiseInstalledPlugins(digest: () => string): RequestHandler {
	return function advertiseInstalledPlugins(_req, res, next) {
		res.setHeader(INSTALLED_PLUGINS_HEADER, digest());
		next();
	};
}
