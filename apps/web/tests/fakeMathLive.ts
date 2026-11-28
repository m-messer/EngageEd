// A stand-in for MathLive's <math-field> (F12), for specs that mount a maths
// question: MathLive's custom element does not run in jsdom. It holds its
// LaTeX in `value` and reflects `readOnly` to an attribute, as MathLive does.
// A spec mocks the "mathlive" module with `fakeMathLiveModule`, imported
// inside the mock's factory, and types into a field with `typeMaths`, which
// sets the value and fires `input` as MathLive does on each keystroke. Typing
// and the phone's maths keyboard in a real browser are for the Playwright
// spec.

/** The stand-in for MathfieldElement. */
export class FakeMathfieldElement extends HTMLElement {
	static soundsDirectory: string | null = null;
	static fontsDirectory: string | null = null;

	private currentValue = "";

	get value(): string {
		return this.currentValue;
	}

	set value(latex: string) {
		this.currentValue = latex;
	}

	get readOnly(): boolean {
		return this.hasAttribute("read-only");
	}

	set readOnly(readOnly: boolean) {
		this.toggleAttribute("read-only", Boolean(readOnly));
	}
}

/** The module `mathlive` as the stand-in: importing it defines <math-field>, as the real module does. */
export function fakeMathLiveModule() {
	if (!customElements.get("math-field")) {
		customElements.define("math-field", FakeMathfieldElement);
	}
	return { MathfieldElement: FakeMathfieldElement };
}

/** Every maths field on the page, once MathLive has loaded. */
export function mathFields(): FakeMathfieldElement[] {
	return [...document.querySelectorAll<FakeMathfieldElement>("math-field")];
}

/**
 * A maths field's accessible name: MathInput names it with aria-labelledby
 * (the text of each element it points to, joined), or else aria-label.
 */
export function mathFieldName(field: Element): string {
	const labelledBy = field.getAttribute("aria-labelledby");
	if (labelledBy) {
		return labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim() ?? "").join(" ").replace(/\s+/g, " ").trim();
	}
	return field.getAttribute("aria-label")?.trim() ?? "";
}

/** The maths field with this accessible name, or undefined. */
export function mathFieldNamed(name: string | RegExp): FakeMathfieldElement | undefined {
	return mathFields().find((field) => (typeof name === "string" ? mathFieldName(field) === name : name.test(mathFieldName(field))));
}

/** Types LaTeX into a maths field as MathLive reports it: the new value, then an `input` event. */
export function typeMaths(field: HTMLElement, latex: string) {
	(field as FakeMathfieldElement).value = latex;
	field.dispatchEvent(new Event("input", { bubbles: true }));
}
