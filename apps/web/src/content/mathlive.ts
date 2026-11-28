// MathLive, the maths input (ADR-005, F12), loads on first use in its own
// chunk: a page without a maths question never downloads it. Its fonts come
// from its own stylesheet, which the build bundles beside it, so nothing is
// fetched from a remote server, and its sounds are off.

let mathLive: Promise<void> | undefined;

/**
 * Loads MathLive once, however many inputs ask at the same time, which
 * defines the math-field element. A failed load is forgotten, so a later
 * input tries again.
 */
export function loadMathLive(): Promise<void> {
	mathLive ??= (async () => {
		const [{ MathfieldElement }] = await Promise.all([import("mathlive"), import("mathlive/fonts.css")]);
		// Its fonts are in the stylesheet above; with no directory it never fetches them itself.
		MathfieldElement.fontsDirectory = null;
		MathfieldElement.soundsDirectory = null;
	})();
	const loading = mathLive;
	loading.catch(() => {
		if (mathLive === loading) {
			mathLive = undefined;
		}
	});
	return loading;
}
