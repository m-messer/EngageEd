/**
 * plugins/index.ts
 *
 * Automatically included in `./src/main.ts`
 */

// Zod first: a module the router imports may parse before the other plugins load.
import "./zod";
// Types
import type { App } from "vue";
import { HOST_KIT } from "@engageed/plugin-sdk/web";
import router from "../router";
import { hostKit } from "./hostKit";
import { followInstalledPlugins } from "./installedPlugins";
// Plugins
import vuetify from "./vuetify";

export { hostKit } from "./hostKit";

export function registerPlugins(app: App) {
	app.use(vuetify).use(router);
	app.provide(HOST_KIT, hostKit);
	followInstalledPlugins();
}
