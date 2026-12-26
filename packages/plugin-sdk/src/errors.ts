/**
 * The instructor's content cannot be stored, for a reason only the question
 * type can see. Core shows the message to the instructor as a 400.
 */
export class QuestionContentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "QuestionContentError";
	}
}

/**
 * A student's answer does not fit the question, for a reason only the
 * question type can see. Core shows the message to the student as a 400.
 */
export class AnswerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AnswerError";
	}
}

/**
 * A plugin cannot be installed: its manifest does not parse, it needs
 * another plugin contract version, its type clashes with another plugin's,
 * or its parts do not fit together. The message names the plugin, and the
 * service refuses to start with it.
 */
export class PluginRegistryError extends Error {
	/** The id of the plugin at fault, when its manifest gave one. */
	readonly pluginId: string | undefined;

	constructor(message: string, pluginId?: string) {
		super(message);
		this.name = "PluginRegistryError";
		this.pluginId = pluginId;
	}
}
