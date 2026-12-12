import Vue from "@vitejs/plugin-vue";
import Vuetify from "vite-plugin-vuetify";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [Vue(), Vuetify({ autoImport: true, styles: "none" })],
	test: {
		include: ["tests/spec/**/*.spec.ts"],
		passWithNoTests: true,
		setupFiles: ["tests/support/setup.ts"],
		environment: "jsdom",
		// The live specs share the checker's replicas, and the abandoned-call
		// spec needs them idle: a call that waits in the proxy's queue reaches
		// its replica late and can still be running when its caller gives up.
		fileParallelism: false,
		// vite-plugin-vuetify resolves its virtual files in memory, so cached transforms fail to load them.
		fsModuleCache: false,
		server: { deps: { inline: ["vuetify"] } },
	},
});
