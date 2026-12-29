import { resolve } from "node:path";
import { buildPlugin } from "@engageed/plugin-archive/build";
import { type Publisher, signedArchiveOf } from "./plugin-archives";

/*
 * The sample plugin of examples/plugins/rating, built and signed as another
 * publisher's would be. No app names it or depends on it.
 */

export const RATING_TYPE = "org.example.rating";

/** The plugin's own sentence for a rating its question's scale does not have. */
export const RATING_OFF_THE_SCALE = "Your rating is not on this question's scale. Reload the page and try again.";

export async function ratingArchive(publisher: Publisher): Promise<Uint8Array> {
	const files = await buildPlugin({ root: resolve(import.meta.dirname, "../../../../examples/plugins/rating") });
	return signedArchiveOf(files, publisher);
}

/** A rating question from 0 to 4, as an instructor sends it. */
export function ratingInput(prompt = "How sure are you?") {
	return { type: RATING_TYPE, prompt, content: { minimum: 0, maximum: 4, minimumLabel: "Not at all", maximumLabel: "Entirely" } };
}

export function rating(value: number) {
	return { type: RATING_TYPE, value };
}

/** How many students gave each rating from 0 to 4. */
export function ratingCounts(...counts: number[]) {
	return counts.map((count, value) => ({ value, count }));
}
