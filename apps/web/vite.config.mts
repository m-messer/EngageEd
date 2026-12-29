// Plugins

import { fileURLToPath, URL } from "node:url";
import Vue from "@vitejs/plugin-vue";
import Fonts from "unplugin-fonts/vite";
import Components from "unplugin-vue-components/vite";
import VueRouter from "unplugin-vue-router/vite";

// Utilities
import { defineConfig } from "vitest/config";
import Vuetify, { transformAssetUrls } from "vite-plugin-vuetify";
import { hostModules } from "./build/hostModules";

// The API the dev server proxies to, so the session cookie is same-origin in
// development. Override with API_PROXY_TARGET, e.g. when the API runs elsewhere.
const apiProxyTarget = process.env.API_PROXY_TARGET ?? "http://localhost:3000";

const apiProxy = {
	"/api": {
		target: apiProxyTarget,
		xfwd: true,
	},
	"/socket.io": {
		target: apiProxyTarget,
		ws: true,
		xfwd: true,
	},
	// Installed plugins' browser files (ADR-016).
	"/plugins/": {
		target: apiProxyTarget,
		xfwd: true,
	},
};

// https://vitejs.dev/config/
export default defineConfig({
	plugins: [
		VueRouter({
			dts: "src/typed-router.d.ts",
		}),
		Vue({
			template: {
				transformAssetUrls,
				// MathLive's maths input, a custom element it defines when it loads.
				compilerOptions: { isCustomElement: (tag) => tag === "math-field" },
			},
		}),
		// https://github.com/vuetifyjs/vuetify-loader/tree/master/packages/vite-plugin#readme
		Vuetify({
			autoImport: true,
			styles: {
				configFile: "src/styles/settings.scss",
			},
		}),
		Components({
			dts: "src/components.d.ts",
		}),
		hostModules(),
		Fonts({
			fontsource: {
				families: [
					{
						name: "Roboto",
						weights: [100, 300, 400, 500, 700, 900],
						styles: ["normal", "italic"],
					},
				],
			},
		}),
	],
	optimizeDeps: {
		exclude: [
			"vuetify",
			"vue-router",
			"unplugin-vue-router/runtime",
			"unplugin-vue-router/data-loaders",
			"unplugin-vue-router/data-loaders/basic",
		],
	},
	define: { "process.env": {} },
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src", import.meta.url)),
		},
		extensions: [".js", ".json", ".jsx", ".mjs", ".ts", ".tsx", ".vue"],
	},
	server: {
		// 3000 is the API's port.
		port: 5173,
		strictPort: true,
		proxy: apiProxy,
	},
	preview: {
		proxy: apiProxy,
	},
	css: {
		preprocessorOptions: {
			sass: {
				api: "modern-compiler",
			},
			scss: {
				api: "modern-compiler",
			},
		},
	},
	test: {
		setupFiles: ['./vitest.setup.ts'],
		globals: true,
		// Fresh axios mocks for every test, so a leftover mockResolvedValueOnce cannot leak into the next.
		mockReset: true,
		// Full-app specs lazy-load pages, and the first load in a worker transforms
		// Vuetify from scratch (no fs cache, see below). Under parallel load that
		// alone can exceed the 5 s default and make those tests flaky.
		testTimeout: 15_000,
		environment: "jsdom",
		// vite-plugin-vuetify resolves its virtual sass files in memory, so cached transforms fail to load them.
		fsModuleCache: false,
		server: {
			deps: {
				inline: ["vuetify"],
			},
		},
	},
});
