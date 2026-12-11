import type { CheckRequest } from "@engageed/checkers";
import { PLUGINS } from "@engageed/plugins";

/*
 * What the worker's evaluate job needs from each question type with a
 * checker (ADR-012, ADR-013): the check request for an answer, from the
 * version's stored content and the stored answer. Each plugin's checker part
 * builds it (ADR-015); this reads the stored values with the plugin's own
 * schemas first, since the database holds whatever was once written.
 */

/** The check of a stored answer to a question of the type, or undefined when the content or the answer does not parse. */
type ToCheckRequest = (content: unknown, answer: unknown) => CheckRequest<never> | undefined;

function toCheckRequestOf(plugin: (typeof PLUGINS)[number]): ToCheckRequest | undefined {
	const { checked } = plugin;
	if (checked === undefined) {
		return undefined;
	}
	return (content, answer) => {
		const parsedContent = plugin.shared.schemas.content.safeParse(content);
		// A stored answer holds its type beside the type's own fields; the plugin's schema takes the fields alone.
		const { type, ...fields } = (answer ?? {}) as Record<string, unknown>;
		if (type !== plugin.type) {
			return undefined;
		}
		const parsedAnswer = plugin.shared.schemas.answer.safeParse(fields);
		if (!parsedContent.success || !parsedAnswer.success) {
			return undefined;
		}
		return checked.toCheckRequest(parsedContent.data, parsedAnswer.data) as CheckRequest<never>;
	};
}

export const checkedTypes: Readonly<Record<string, ToCheckRequest>> = Object.fromEntries(
	PLUGINS.flatMap((plugin) => {
		const toCheckRequest = toCheckRequestOf(plugin);
		return toCheckRequest === undefined ? [] : [[plugin.type, toCheckRequest]];
	}),
);

/** Whether a stored question type has a checker. */
export function isCheckedType(type: string): boolean {
	return Object.prototype.hasOwnProperty.call(checkedTypes, type);
}
