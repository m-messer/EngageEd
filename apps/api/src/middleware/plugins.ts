import type { RequestHandler } from "express";
import type { PluginHost } from "@engageed/plugin-host";

/**
 * Runs each request on the plugins that are newest when it starts, until its
 * response closes, finished or aborted (ADR-016). Whatever the request leaves
 * behind, such as a pooled connection it opened, lets go of them then.
 */
export function runOnOneSetOfPlugins(pluginHost: Pick<PluginHost<unknown>, "run">): RequestHandler {
	return (_req, res, next) => {
		void pluginHost.run(() => {
			const closed = new Promise<void>((settle) => {
				res.once("close", () => settle());
			});
			next();
			return closed;
		});
	};
}
