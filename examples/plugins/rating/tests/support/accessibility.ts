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

/** An element's accessible name: by the elements it is labelled by, its own label, or its label elements. */
export function nameOf(element: Element): string {
	const referenced = textOfReferenced(element, "aria-labelledby");
	if (referenced !== "") {
		return referenced;
	}
	const own = plainText(element.getAttribute("aria-label"));
	if (own !== "") {
		return own;
	}
	const [label] = element instanceof HTMLInputElement ? [...(element.labels ?? [])] : [];
	return plainText(label?.textContent);
}

/** Everything said when an element takes focus: its name, its value in words and its description. */
export function spokenOn(element: Element): string {
	return [nameOf(element), plainText(element.getAttribute("aria-valuetext")), textOfReferenced(element, "aria-describedby")].join(" ");
}

/** The whole numbers a text shows, in order. */
export function numbersIn(text: string): number[] {
	const spaced = [...text].map((character) => (character >= "0" && character <= "9" ? character : " ")).join("");
	return spaced.split(" ").filter((digits) => digits !== "").map(Number);
}
