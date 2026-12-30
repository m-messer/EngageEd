/* What a screen reader is told about an element, as far as these components need it. */

/** Text without line breaks or runs of spaces, which a template's layout may add. */
export function plainText(text: string | null | undefined): string {
	return (text ?? "").replaceAll("\n", " ").replaceAll("\t", " ").replaceAll(" ", " ").split(" ").filter((word) => word !== "").join(" ");
}

/** The text of the elements an attribute refers to by id. */
function textOfReferenced(element: Element, attribute: string): string {
	const ids = (element.getAttribute(attribute) ?? "").split(" ").filter((id) => id !== "");
	return plainText(ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
}

/** An element's accessible name: by the elements it is labelled by, its own label, its label elements, or its text. */
export function nameOf(element: Element): string {
	const referenced = textOfReferenced(element, "aria-labelledby");
	if (referenced !== "") {
		return referenced;
	}
	const own = plainText(element.getAttribute("aria-label"));
	if (own !== "") {
		return own;
	}
	const labels = element instanceof HTMLInputElement ? [...(element.labels ?? [])] : [];
	if (labels.length > 0) {
		return plainText(labels.map((label) => label.textContent).join(" "));
	}
	return element instanceof HTMLButtonElement ? plainText(element.textContent) : "";
}

/** Everything said when an element takes focus: its name and its description. */
export function spokenOn(element: Element): string {
	return [nameOf(element), textOfReferenced(element, "aria-describedby")].join(" ");
}
