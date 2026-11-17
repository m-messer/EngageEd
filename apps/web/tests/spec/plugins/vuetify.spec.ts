import { describe, expect, it } from "vitest";
import vuetify from "@/plugins/vuetify";

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
	const [r, g, b] = [1, 3, 5].map((start) => {
		const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
		return channel <= 0.039_28 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (light + 0.05) / (dark + 0.05);
}

describe("the dark theme", () => {
	const colors = vuetify.theme.themes.value.dark.colors;

	// Alerts, buttons and chips put on-<colour> text on a <colour> background.
	// Left unset, Vuetify picks white for most of these, which fails.
	it.each(["primary", "secondary", "error", "info", "success", "warning"])(
		"puts text on %s at 4.5:1 or more",
		(name) => {
			const background = colors[name];
			const text = colors[`on-${name}`];
			expect(text, `on-${name} is set`).toBeDefined();
			expect(contrast(text, background), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
		},
	);

	it("shows error text on the dark surfaces at 4.5:1 or more", () => {
		for (const surface of [colors.background, colors.surface]) {
			expect(contrast(colors.error, surface), `${colors.error} on ${surface}`).toBeGreaterThanOrEqual(4.5);
		}
	});
});
