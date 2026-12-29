import { defineConfig, devices } from "@playwright/test";
import { BASE_URL } from "./env.js";

const CI = Boolean(process.env.CI);

/** The spec that installs a plugin while the stack runs (F15). */
const LIVE_INSTALL_SPEC = "**/specs/live-install.spec.ts";

/**
 * Runs against a stack that is already up (see README.md); it never starts
 * one. `setup` signs each instructor in once through the identity provider and
 * saves the session, and every other test reuses it.
 */
export default defineConfig({
	testDir: ".",
	fullyParallel: true,
	forbidOnly: CI,
	retries: CI ? 2 : 0,
	workers: CI ? 2 : undefined,
	reporter: CI ? [["list"], ["html", { open: "never" }]] : [["list"], ["html", { open: "on-failure" }]],
	globalSetup: "./global-setup.ts",
	use: {
		baseURL: BASE_URL,
		trace: "on-first-retry",
		screenshot: "only-on-failure",
	},
	projects: [
		{
			name: "setup",
			testMatch: /auth\.setup\.ts$/,
		},
		{
			name: "chromium",
			testMatch: /specs\/.*\.spec\.ts$/,
			testIgnore: LIVE_INSTALL_SPEC,
			use: { ...devices["Desktop Chrome"] },
			dependencies: ["setup"],
		},
		{
			// Installs a plugin into the running stack, which changes what every open
			// page is offered, so it runs once every other spec has finished.
			name: "live-install",
			testMatch: LIVE_INSTALL_SPEC,
			use: { ...devices["Desktop Chrome"] },
			dependencies: ["setup", "chromium"],
		},
	],
});
