import { createFakeChecker } from "@engageed/checkers/testing";
import { z } from "zod";
import { FIRST_PARTY_TYPES, type PluginManifest } from "./manifest.js";
import { type CheckedPart, defineServerPlugin, type ServerQuestionPlugin } from "./server.js";

/**
 * Core's checker facade (ADR-012), with its time limit and error mapping, so
 * a plugin's tests can put the plugin's checker behind it as core does
 * without importing core's checker package.
 */
export { createCheckerFacade } from "@engageed/checkers";
export type { CheckerFacade } from "@engageed/checkers";

/**
 * Test fixtures for the plugin contract (ADR-015): a small third-party
 * plugin, `org.example.short`, that core knows nothing about, and copies of
 * it with one thing wrong each, which `createQuestionRegistry` must refuse.
 * Tests in core build registries and apps from them to show that nothing
 * outside a plugin names its type.
 *
 * The short answer type: the instructor gives the accepted answers, a
 * student types one line of text, and it is correct when it matches an
 * accepted answer, ignoring case and the spaces around it. Its content is
 * at version 2; version 1 stored a single accepted answer.
 */

/** The type, and id, of the fake third-party plugin. */
export const SHORT_TYPE = "org.example.short";

/** The longest accepted answer or student answer the short type takes. */
export const SHORT_ANSWER_MAX_LENGTH = 200;

const acceptedAnswerSchema = z
	.string()
	.trim()
	.min(1, "An accepted answer can't be empty.")
	.max(SHORT_ANSWER_MAX_LENGTH, `An accepted answer has at most ${SHORT_ANSWER_MAX_LENGTH} characters.`);

const shortContentSchema = z
	.object({
		answers: z.array(acceptedAnswerSchema).min(1, "A short answer question needs at least one accepted answer."),
	})
	.strict();

const shortStudentContentSchema = z.object({}).strict();

const shortAnswerSchema = z
	.object({
		text: z
			.string()
			.trim()
			.min(1, "Type an answer.")
			.max(SHORT_ANSWER_MAX_LENGTH, `An answer has at most ${SHORT_ANSWER_MAX_LENGTH} characters.`),
	})
	.strict();

const shortResultsSchema = z
	.object({
		answers: z.array(z.object({ text: z.string(), count: z.number().int().min(1) }).strict()),
	})
	.strict();

const shortFeedbackSchema = z.object({ acceptedAnswers: z.array(z.string()) }).strict();

/** The short answer type's own types, by the contract's names. */
export interface ShortTypes {
	Content: z.infer<typeof shortContentSchema>;
	ContentInput: z.infer<typeof shortContentSchema>;
	StudentContent: z.infer<typeof shortStudentContentSchema>;
	Answer: z.infer<typeof shortAnswerSchema>;
	Results: z.infer<typeof shortResultsSchema>;
	Feedback: z.infer<typeof shortFeedbackSchema>;
}

/** How two short answers are compared: ignoring case and the spaces around them. */
function normaliseShortAnswer(text: string): string {
	return text.trim().toLowerCase();
}

/** The manifest of the fake plugin. */
export const shortManifest: PluginManifest = {
	id: SHORT_TYPE,
	name: "Short answer",
	version: "0.1.0",
	requires: "^1.0.0",
	publisher: "Example Org",
	licence: "AGPL-3.0-or-later",
	maturity: "alpha",
};

/** A valid server plugin of a type core has never heard of. It has no checker part. */
export const shortPlugin = defineServerPlugin<ShortTypes>({
	manifest: shortManifest,
	type: SHORT_TYPE,
	shared: {
		schemas: {
			content: shortContentSchema,
			contentInput: shortContentSchema,
			studentContent: shortStudentContentSchema,
			answer: shortAnswerSchema,
			results: shortResultsSchema,
			feedback: shortFeedbackSchema,
		},
		contentVersion: 2,
		upgrades: {
			// Version 1 kept one accepted answer as `answer`; version 2 keeps a list.
			1: (content) => {
				const stored = content as { answer: unknown };
				return { answers: [stored.answer] };
			},
		},
		summarise(content, entries) {
			const counts = new Map<string, { text: string; count: number }>();
			for (const entry of entries) {
				const key = normaliseShortAnswer(entry.answer.text);
				const existing = counts.get(key);
				if (existing) {
					existing.count += 1;
				} else {
					counts.set(key, { text: entry.answer.text.trim(), count: 1 });
				}
			}
			return { answers: [...counts.values()] };
		},
		feedbackFor(content, answer) {
			const feedback = { acceptedAnswers: content.answers };
			if (answer === null) {
				return { verdict: "unanswered", feedback };
			}
			const accepted = content.answers.map(normaliseShortAnswer);
			const correct = accepted.includes(normaliseShortAnswer(answer.text));
			return { verdict: correct ? "correct" : "incorrect", feedback };
		},
	},
	server: {
		toStoredContent(input) {
			return { answers: [...input.answers] };
		},
		toStudentContent() {
			return {};
		},
		validateAnswer() {
			// Any line of text the answer schema accepts is an answer to any short answer question.
		},
	},
});

/** The type, and id, of the fake plugin with a checker part. */
export const SHORT_CHECKED_TYPE = "org.example.short-checked";

/** The checker part of the checked short answer type, whose configuration variables are `CHECKER_SHORT_*`. */
const shortCheckedPart: CheckedPart<ShortTypes, Record<never, never>, { URL: string }> = {
	envName: "SHORT",
	options: z.object({ URL: z.url().default("http://checker-short:8080") }),
	createChecker() {
		return createFakeChecker<Record<never, never>>({ mode: "answer" });
	},
	referencesToCheck(input) {
		return {
			references: input.answers.map((answer, index) => ({ value: answer, name: `accepted answer ${index + 1}` })),
			settings: {},
		};
	},
	previewSettings() {
		return {};
	},
	toCheckRequest(content, answer) {
		return { references: [...content.answers], response: answer.text, settings: {} };
	},
};

/** The short answer type again, under its own id, with a checker part. */
export const shortCheckedPlugin = defineServerPlugin<ShortTypes, Record<never, never>, { URL: string }>({
	...shortPlugin,
	manifest: { ...shortManifest, id: SHORT_CHECKED_TYPE, name: "Checked short answer" },
	type: SHORT_CHECKED_TYPE,
	checked: shortCheckedPart,
});

/**
 * The fake plugin with one thing wrong, for the registry's boot checks. Each
 * is refused by `createQuestionRegistry` on its own.
 */

/** Its id is not a reverse domain name in lower case, so the registry has no id to name it by. */
export const shortWithBadId: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	manifest: { ...shortManifest, id: "Short Answer" },
	type: "Short Answer",
};

/** Its manifest names no publisher. */
const { publisher: _omittedPublisher, ...manifestWithoutPublisher } = shortManifest;
export const shortWithoutPublisher: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	// The manifest is malformed on purpose, so it does not fit its type.
	manifest: manifestWithoutPublisher as PluginManifest,
};

/** Its own version is not a semantic version. */
export const shortWithBadVersion: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	manifest: { ...shortManifest, version: "one" },
};

/** It needs a plugin contract this core does not implement. */
export const shortRequiringNextApi: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	manifest: { ...shortManifest, requires: "^2.0.0" },
};

/** Its `requires` is not a semantic version range. */
export const shortWithBadRequires: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	manifest: { ...shortManifest, requires: "whenever" },
};

/** A third-party plugin that claims a first-party type: the first one FIRST_PARTY_TYPES lists. */
export const shortClaimingFirstPartyType: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	type: Object.values(FIRST_PARTY_TYPES)[0],
};

/** Its type is neither its id nor a first-party type. */
export const shortWithAnotherType: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	type: "org.example.long",
};

/** Its content version is below 1. */
export const shortWithZeroContentVersion: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	shared: { ...shortPlugin.shared, contentVersion: 0 },
};

/** Its content version is not a whole number. */
export const shortWithFractionalContentVersion: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	shared: { ...shortPlugin.shared, contentVersion: 2.5 },
};

/** Its content is at version 3, but it has no step from version 2. */
export const shortWithUpgradeGap: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	shared: { ...shortPlugin.shared, contentVersion: 3 },
};

/** Its content is at version 2, but it has no upgrade steps at all. */
export const shortWithoutUpgrades: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	shared: { ...shortPlugin.shared, upgrades: undefined },
};

/** Its checker part's `envName` is not upper snake case. */
export const shortCheckedWithBadEnvName: ServerQuestionPlugin<ShortTypes, Record<never, never>, { URL: string }> = {
	...shortCheckedPlugin,
	checked: { ...shortCheckedPart, envName: "short-checker" },
};

/** Its answer schema is not a schema: it has no `safeParse`. */
export const shortWithAnswerSchemaThatIsNotOne: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	shared: {
		...shortPlugin.shared,
		// Malformed on purpose, so it does not fit its type.
		schemas: { ...shortPlugin.shared.schemas, answer: {} as typeof shortAnswerSchema },
	},
};

/** Its shared part has no feedbacker. */
const { feedbackFor: _omittedFeedbackFor, ...sharedWithoutFeedbacker } = shortPlugin.shared;
export const shortWithoutFeedbacker: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	// Malformed on purpose, so it does not fit its type.
	shared: sharedWithoutFeedbacker as typeof shortPlugin.shared,
};

/** Its server part cannot show a question to a student: it has no `toStudentContent`. */
const { toStudentContent: _omittedToStudentContent, ...serverWithoutStudentContent } = shortPlugin.server;
export const shortWithoutStudentContent: ServerQuestionPlugin<ShortTypes> = {
	...shortPlugin,
	// Malformed on purpose, so it does not fit its type.
	server: serverWithoutStudentContent as typeof shortPlugin.server,
};

/** Its checker part cannot check a stored answer: it has no `toCheckRequest`. */
const { toCheckRequest: _omittedToCheckRequest, ...checkedPartWithoutCheckRequest } = shortCheckedPart;
export const shortCheckedWithoutCheckRequest: ServerQuestionPlugin<ShortTypes, Record<never, never>, { URL: string }> = {
	...shortCheckedPlugin,
	// Malformed on purpose, so it does not fit its type.
	checked: checkedPartWithoutCheckRequest as typeof shortCheckedPart,
};

/** Its checker part's `envName` would read `CHECKER_TIMEOUT_MS`, which is core's own time limit. */
export const shortCheckedWithReservedEnvName: ServerQuestionPlugin<ShortTypes, Record<never, never>, { URL: string }> = {
	...shortCheckedPlugin,
	checked: { ...shortCheckedPart, envName: "TIMEOUT" },
};

/** The checked short answer type under another id and type, with a checker part named by `envName`. */
function shortCheckedUnder(id: string, envName: string): ServerQuestionPlugin<ShortTypes, Record<never, never>, { URL: string }> {
	return {
		...shortCheckedPlugin,
		manifest: { ...shortManifest, id, name: "Another checked short answer" },
		type: id,
		checked: { ...shortCheckedPart, envName },
	};
}

/** Valid on its own, but its `envName` is `SHORT`, which `shortCheckedPlugin` already has. */
export const shortCheckedSharingEnvName = shortCheckedUnder("org.example.short-checked-twin", "SHORT");

/** Valid on its own, but its `envName`, `SHORT_EXTRA`, is inside `shortCheckedPlugin`'s: `CHECKER_SHORT_EXTRA_URL` would be read by both. */
export const shortCheckedInsideEnvName = shortCheckedUnder("org.example.short-checked-extra", "SHORT_EXTRA");
