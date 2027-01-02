import { defineConfig } from "@playwright/test";
import { BASE_URL } from "./env.js";

/**
 * Seeds the running stack with the template collections (seed/template.ts)
 * in alice's account: `npm run seed -w @engageed/e2e`. It signs in through
 * the identity provider as the suite does, reads the same `E2E_*` variables,
 * and never starts a stack.
 */
export default defineConfig({
	testDir: ".",
	workers: 1,
	globalSetup: "./global-setup.ts",
	reporter: [["list"]],
	use: { baseURL: BASE_URL },
	projects: [
		{
			name: "setup",
			testMatch: /auth\.setup\.ts$/,
		},
		{
			name: "seed",
			testMatch: /seed\/collections\.seed\.ts$/,
			dependencies: ["setup"],
		},
	],
});
