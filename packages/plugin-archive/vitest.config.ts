import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/spec/**/*.spec.ts"],
		passWithNoTests: true,
		// The build specs run Vite, which takes longer on a busy machine than the default allows.
		testTimeout: 60_000,
	},
});
