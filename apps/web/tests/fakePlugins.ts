import { shortPlugin } from "@engageed/plugin-sdk/testing";
import { defineWebPlugin, type WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import type { QuestionTypeComponents } from "../src/question-types";
import { defineComponent } from "vue";
import { deferred } from "./utils";

// Web plugins of question types the app has never seen (ADR-015), for specs
// that register a type of their own with `registerQuestionType`. Each is the
// SDK's short answer plugin under another type, with a web part whose
// `load()` the spec controls.

/** A component that renders nothing, for the kinds a spec does not look at. */
export const RendersNothing = defineComponent({ name: "RendersNothing", setup: () => () => null });

/** A type's five components: the ones given, and ones that render nothing for the rest. */
export function pluginComponents(given: Partial<QuestionTypeComponents> = {}): QuestionTypeComponents {
	return {
		summary: RendersNothing,
		editor: RendersNothing,
		answer: RendersNothing,
		feedback: RendersNothing,
		results: RendersNothing,
		...given,
	};
}

/**
 * A web plugin whose type, and id, is `type` (a reverse domain name, as a
 * third-party type must be), labelled `label`, whose components come from `load`.
 */
export function fakeWebPlugin(type: string, load: () => Promise<QuestionTypeComponents>, label = "Short answer"): WebQuestionPlugin {
	// Both loaders share one call of `load` while it is pending or once it has succeeded.
	let loading: Promise<QuestionTypeComponents> | undefined;
	const loadShared = () => {
		if (!loading) {
			const attempt = load();
			loading = attempt;
			attempt.catch(() => {
				if (loading === attempt) {
					loading = undefined;
				}
			});
		}
		return loading;
	};
	const plugin = defineWebPlugin({
		manifest: { ...shortPlugin.manifest, id: type, name: label },
		type,
		shared: shortPlugin.shared,
		web: {
			label,
			noun: `${label.toLowerCase()} question`,
			emptyDraft: () => ({ answer: "" }),
			toDraft: (content) => ({ answer: content.answers[0] ?? "" }),
			toContent: (draft: { answer: string }) => ({ answers: [draft.answer] }),
			emptyAnswer: () => ({ text: "" }),
			loadStudentComponents: async () => {
				const { answer, feedback } = await loadShared();
				return { answer, feedback };
			},
			loadInstructorComponents: async () => {
				const { summary, editor, results } = await loadShared();
				return { summary, editor, results };
			},
		},
	});
	return plugin as unknown as WebQuestionPlugin;
}

/** A `load()` the spec finishes by hand, which counts how often it was called. */
export function heldLoad() {
	const held = deferred();
	let calls = 0;
	return {
		load: async (): Promise<QuestionTypeComponents> => {
			calls += 1;
			return held.promise;
		},
		finish: (components: QuestionTypeComponents) => held.resolve(components),
		calls: () => calls,
	};
}
