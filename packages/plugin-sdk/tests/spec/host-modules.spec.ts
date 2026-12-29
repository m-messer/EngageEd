import { describe, expect, it } from "vitest";
import { isServerHostModule, isWebHostModule, WEB_HOST_MODULES } from "../../src/index.js";

describe("the modules the host gives an installed plugin", () => {
	it("are, in the browser, Vue, Vuetify and the SDK's browser entries", () => {
		for (const specifier of [
			"vue",
			"vuetify",
			"vuetify/components/VSlider",
			"@engageed/plugin-sdk",
			"@engageed/plugin-sdk/web",
			"@engageed/plugin-sdk/maths",
		]) {
			expect(isWebHostModule(specifier), specifier).toBe(true);
		}
	});

	it.each([
		"zod",
		"axios",
		"node:crypto",
		"@engageed/shared",
		"@engageed/plugin-sdk/server",
		"@engageed/plugin-sdk/testing",
		"vuetify/components",
		"vuetify/components/VNothing",
		"https://example.org/module.js",
		"constructor",
	])("are not, in the browser, %s", (specifier) => {
		expect(isWebHostModule(specifier)).toBe(false);
	});

	it("are, on the server, the SDK's server entries and Node's crypto", () => {
		for (const specifier of [
			"@engageed/plugin-sdk",
			"@engageed/plugin-sdk/server",
			"@engageed/plugin-sdk/maths",
			"node:crypto",
		]) {
			expect(isServerHostModule(specifier), specifier).toBe(true);
		}
	});

	it.each(["zod", "vue", "pg", "@engageed/db", "@engageed/plugin-sdk/web", "@engageed/plugin-sdk/testing", "node:fs", "crypto"])(
		"are not, on the server, %s",
		(specifier) => {
			expect(isServerHostModule(specifier)).toBe(false);
		},
	);

	it("are listed once each and cannot be changed", () => {
		expect(new Set(WEB_HOST_MODULES).size).toBe(WEB_HOST_MODULES.length);
		expect(Object.isFrozen(WEB_HOST_MODULES)).toBe(true);
	});
});
