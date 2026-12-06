import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["tests/spec/**/*.spec.ts"],
		passWithNoTests: true,
		// The live specs share the checker's replicas, and the abandoned-call
		// spec needs them idle: a call that waits in the proxy's queue reaches
		// its replica late and can still be running when its caller gives up.
		fileParallelism: false,
	},
});
