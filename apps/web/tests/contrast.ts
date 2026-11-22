// WCAG contrast arithmetic shared by the theme and code-highlighting specs.

/** Expands #rgb to #rrggbb; Vuetify writes the colours it derives as #fff and #000. */
export function longHex(hex: string): string {
	return hex.length === 4 ? `#${[...hex.slice(1)].map((digit) => digit + digit).join("")}` : hex;
}

/** WCAG relative luminance of a #rgb or #rrggbb colour. */
export function luminance(hex: string): number {
	const long = longHex(hex);
	const [red, green, blue] = [1, 3, 5].map((start) => {
		const channel = Number.parseInt(long.slice(start, start + 2), 16) / 255;
		return channel <= 0.039_28 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** The #rrggbb seen when `top` is drawn at `opacity` over `bottom`. */
export function blend(top: string, bottom: string, opacity: number): string {
	const channels = (hex: string) => [1, 3, 5].map((start) => Number.parseInt(longHex(hex).slice(start, start + 2), 16));
	const [over, under] = [channels(top), channels(bottom)];
	return `#${over
		.map((channel, index) => Math.round(channel * opacity + under[index] * (1 - opacity)).toString(16).padStart(2, "0"))
		.join("")}`;
}

export function contrast(first: string, second: string): number {
	const [lighter, darker] = [luminance(first), luminance(second)].sort((left, right) => right - left);
	return (lighter + 0.05) / (darker + 0.05);
}
