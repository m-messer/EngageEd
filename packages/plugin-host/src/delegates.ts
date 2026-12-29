import type { CheckerFacade } from "@engageed/checkers";
import type { ServerRegistry } from "@engageed/plugin-sdk/server";

/*
 * What a service keeps while the plugins behind it change (ADR-016). Each
 * member asks afresh, and none uses `this`, so a function taken off one goes
 * on working.
 */

/** A registry that asks another each time. */
export function delegatingRegistry(current: () => ServerRegistry): ServerRegistry {
	return Object.freeze<ServerRegistry>({
		get plugins() {
			return current().plugins;
		},
		plugin: (type) => current().plugin(type),
		isChecked: (type) => current().isChecked(type),
		readContent: (type, contentVersion, content) => current().readContent(type, contentVersion, content),
		parseContentInput: (type, content) => current().parseContentInput(type, content),
		parseAnswer: (answer) => current().parseAnswer(answer),
		summarise: (question, entries, groups) => current().summarise(question, entries, groups),
		feedbackFor: (question, answer, evaluation, groups) => current().feedbackFor(question, answer, evaluation, groups),
	});
}

/** A checker facade that asks another each time. */
export function delegatingFacade(current: () => CheckerFacade): CheckerFacade {
	return Object.freeze<CheckerFacade>({
		check: (type, request) => current().check(type, request),
		equivalent: (type, first, second, settings) => current().equivalent(type, first, second, settings),
		preview: (type, response, settings) => current().preview(type, response, settings),
		has: (type) => current().has(type),
	});
}
