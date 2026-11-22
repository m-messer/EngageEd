/**
 * plugins/index.ts
 *
 * Automatically included in `./src/main.ts`
 */

// Zod first: a module the router imports may parse before the other plugins load.
import "./zod";
// Types
import type { App } from "vue";
import router from "../router";
// Plugins
import vuetify from "./vuetify";

export function registerPlugins(app: App) {
	app.use(vuetify).use(router);
}
