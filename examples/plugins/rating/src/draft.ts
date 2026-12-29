import type { RatingScale } from "./schemas.js";

/**
 * The editor's form. An end is text while it is typed, so an emptied field
 * stays empty instead of becoming a zero.
 */
export interface RatingDraft {
	minimum: string;
	maximum: string;
	minimumLabel: string;
	maximumLabel: string;
}

/** A new question: a scale from 1 to 5 whose ends have no labels. */
export function emptyRatingDraft(): RatingDraft {
	return { minimum: "1", maximum: "5", minimumLabel: "", maximumLabel: "" };
}

export function ratingDraftFromContent({ minimum, maximum, minimumLabel, maximumLabel }: RatingScale): RatingDraft {
	return { minimum: String(minimum), maximum: String(maximum), minimumLabel, maximumLabel };
}

/** What a field holds as a number. An empty field is no number, and so is text that is not one. */
export function endOf(text: string): number | undefined {
	return text.trim() === "" ? undefined : Number(text);
}

/** The content to send. The API refuses an end that is not a whole number on the scale, so the draft is not checked here. */
export function ratingContentFromDraft({ minimum, maximum, minimumLabel, maximumLabel }: RatingDraft): unknown {
	return { minimum: endOf(minimum), maximum: endOf(maximum), minimumLabel, maximumLabel };
}
