import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/spec/**/*.spec.ts"],
		passWithNoTests: true,
		// The build specs run Vite, which takes longer on a busy machine than the default allows.
		testTimeout: 60_000,
		// Vite colours what it prints whenever it thinks colour is wanted, as it does under CI, so every
		// run here forces colour and a message meant for an author is checked to carry none.
		env: { FORCE_COLOR: "1" },
	},
});
