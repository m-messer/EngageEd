import Vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";
import Vuetify from "vite-plugin-vuetify";

/*
 * The plugin's web entry as a prebuilt library (ADR-015, "The archive"): the
 * host app supplies Vue, Vuetify and the SDK, so none of them is bundled, and
 * the components stay in chunks the entry loads when a question needs them.
 * The tsc build writes the shared and server entries beside it, so the
 * output folder is not emptied.
 */
export default defineConfig({
	plugins: [Vue(), Vuetify({ autoImport: true, styles: "none" })],
	build: {
		emptyOutDir: false,
		minify: false,
		lib: {
			entry: "src/web.ts",
			formats: ["es"],
			fileName: () => "web.js",
		},
		rollupOptions: {
			external: (id) =>
				id === "vue" ||
				id.startsWith("@engageed/") ||
				["zod", "vuetify"].some((name) => id === name || id.startsWith(`${name}/`)),
		},
	},
});
