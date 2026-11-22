import { afterEach, describe, expect, it, vi } from "vitest";
import vuetify from "@/plugins/vuetify";

/** Expands #rgb to #rrggbb; Vuetify writes the colours it derives as #fff and #000. */
function longHex(hex: string): string {
	return hex.length === 4 ? `#${[...hex.slice(1)].map((digit) => digit + digit).join("")}` : hex;
}

/** WCAG relative luminance of a #rgb or #rrggbb colour. */
function luminance(hex: string): number {
	const long = longHex(hex);
	const [r, g, b] = [1, 3, 5].map((start) => {
		const channel = Number.parseInt(long.slice(start, start + 2), 16) / 255;
		return channel <= 0.039_28 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The #rrggbb seen when `top` is drawn at `opacity` over `bottom`. */
function blend(top: string, bottom: string, opacity: number): string {
	const channels = (hex: string) => [1, 3, 5].map((start) => Number.parseInt(longHex(hex).slice(start, start + 2), 16));
	const [over, under] = [channels(top), channels(bottom)];
	return `#${over
		.map((channel, index) => Math.round(channel * opacity + under[index] * (1 - opacity)).toString(16).padStart(2, "0"))
		.join("")}`;
}

function contrast(a: string, b: string): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (light + 0.05) / (dark + 0.05);
}

// The device picks the theme (criterion 1), so both must pass (criteria 2 and 3).
// computedThemes is what Vuetify renders: the configured colours plus the
// on-<colour> it derives for any left unset.
describe.each(["light", "dark"])("the %s theme", (themeName) => {
	const colors = () => vuetify.theme.computedThemes.value[themeName].colors;

	// Alerts, buttons and chips put on-<colour> text on a <colour> background.
	// Left unset, Vuetify picks white for most of these, which fails.
	it.each(["primary", "secondary", "error", "info", "success", "warning"])(
		"puts text on %s at 4.5:1 or more",
		(name) => {
			const background = colors()[name];
			const text = colors()[`on-${name}`];
			expect(background, `${name} is defined`).toBeDefined();
			expect(text, `on-${name} is defined`).toBeDefined();
			expect(contrast(text, background), `${text} on ${background}`).toBeGreaterThanOrEqual(4.5);
		},
	);

	it("shows error text on the background and surface at 4.5:1 or more", () => {
		const { error, background, surface } = colors();
		for (const behind of [background, surface]) {
			expect(contrast(error, behind), `${error} on ${behind}`).toBeGreaterThanOrEqual(4.5);
		}
	});

	// A text field's resting label is on-surface at high × medium emphasis
	// opacity, over a filled field: on-surface at 0.04 on the surface, or
	// 0.04 + the hover opacity while the pointer is over it. axe found the
	// light default (#7a7a7a on #f6f6f6, 3.97:1) in the question editor.
	it("shows a text field's label over the filled field at 4.5:1 or more", () => {
		const { surface, "on-surface": onSurface } = colors();
		const variables = vuetify.theme.computedThemes.value[themeName].variables;
		const labelOpacity = Number(variables["high-emphasis-opacity"]) * Number(variables["medium-emphasis-opacity"]);
		const label = blend(onSurface, surface, labelOpacity);
		for (const fill of [0.04, 0.04 + Number(variables["hover-opacity"])]) {
			const field = blend(onSurface, surface, fill);
			expect(contrast(label, field), `${label} on ${field}`).toBeGreaterThanOrEqual(4.5);
		}
	});
});

describe("the theme follows the device's colour scheme", () => {
	/** Listeners Vuetify registers on the prefers-color-scheme query. */
	let listeners: Array<() => void> = [];
	let prefersDark = false;

	/** jsdom has no matchMedia; this one answers prefers-color-scheme: dark from `prefersDark`. */
	function stubMatchMedia() {
		listeners = [];
		vi.stubGlobal("matchMedia", (query: string) => ({
			get matches() {
				return query.includes("prefers-color-scheme: dark") && prefersDark;
			},
			media: query,
			onchange: null,
			addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
			removeEventListener: (_type: string, listener: () => void) => {
				listeners = listeners.filter((l) => l !== listener);
			},
			addListener: (listener: () => void) => listeners.push(listener),
			removeListener: () => undefined,
			dispatchEvent: () => true,
		}));
	}

	/** A fresh copy of the app's Vuetify instance, created under the stubbed matchMedia. */
	async function freshVuetify() {
		vi.resetModules();
		return (await import("@/plugins/vuetify")).default;
	}

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("is configured as the system theme, not a fixed one", async () => {
		stubMatchMedia();
		expect((await freshVuetify()).theme.isSystem.value).toBe(true);
	});

	it.each([
		[true, "dark"],
		[false, "light"],
	])("prefers dark: %s, uses the %s theme", async (dark, expected) => {
		prefersDark = dark;
		stubMatchMedia();
		const { theme } = await freshVuetify();
		expect(theme.name.value).toBe(expected);
		expect(theme.themeClasses.value).toBe(`v-theme--${expected}`);
	});

	it("switches when the device's preference changes", async () => {
		prefersDark = false;
		stubMatchMedia();
		const { theme } = await freshVuetify();
		expect(theme.name.value).toBe("light");

		prefersDark = true;
		for (const listener of listeners) {
			listener();
		}
		expect(theme.name.value).toBe("dark");

		prefersDark = false;
		for (const listener of listeners) {
			listener();
		}
		expect(theme.name.value).toBe("light");
	});
});
