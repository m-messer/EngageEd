import { Router } from "express";
import type { InstalledPluginsResponse } from "@engageed/shared";

export type PluginsRouterOptions = {
	installedPlugins: { list(): Promise<InstalledPluginsResponse> };
};

/**
 * `GET /api/plugins`: the enabled installed plugins (ADR-016). Public, as
 * students never sign in: the guard lets this one exact path through.
 */
export function createPluginsRouter({ installedPlugins }: PluginsRouterOptions): Router {
	const router = Router();

	router.get("/", async (_req, res) => {
		const listed = await installedPlugins.list();
		// A page reads it again whenever a response's digest differs, so no cache may keep an old one.
		res.set("Cache-Control", "no-store").json(listed satisfies InstalledPluginsResponse);
	});

	return router;
}
