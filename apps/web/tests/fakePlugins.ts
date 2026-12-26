import { shortPlugin } from "@engageed/plugin-sdk/testing";
import { defineWebPlugin, type InstructorComponents, type StudentComponents, type WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import { defineComponent } from "vue";
import { deferred } from "./utils";

// Web plugins of question types the app has never seen (ADR-015), for specs
// that register a type of their own with `registerQuestionType`. Each is the
// SDK's short answer plugin under another type, with a web part whose two
// loaders, the student's and the instructor's, the spec controls.

/** A component that renders nothing, for the kinds a spec does not look at. */
export const RendersNothing = defineComponent({ name: "RendersNothing", setup: () => () => null });

/** A type's student components: the ones given, and ones that render nothing for the rest. */
export function studentComponents(given: Partial<StudentComponents> = {}): StudentComponents {
	return { answer: RendersNothing, feedback: RendersNothing, ...given };
}

/** A type's instructor components: the ones given, and ones that render nothing for the rest. */
export function instructorComponents(given: Partial<InstructorComponents> = {}): InstructorComponents {
	return { summary: RendersNothing, editor: RendersNothing, results: RendersNothing, ...given };
}

/** A web part's two loaders, as a spec gives them. */
export interface FakeLoaders {
	loadStudentComponents(): Promise<StudentComponents>;
	loadInstructorComponents(): Promise<InstructorComponents>;
}

/**
 * A web plugin whose type, and id, is `type` (a reverse domain name, as a
 * third-party type must be), labelled `label`, whose components come from `loaders`.
 */
export function fakeWebPlugin(type: string, loaders: Partial<FakeLoaders>, label = "Short answer"): WebQuestionPlugin {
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
			loadStudentComponents: loaders.loadStudentComponents ?? (async () => studentComponents()),
			loadInstructorComponents: loaders.loadInstructorComponents ?? (async () => instructorComponents()),
		},
	});
	return plugin as unknown as WebQuestionPlugin;
}

/** A loader the spec finishes by hand, which counts how often it was called. */
function heldLoader<Components>() {
	const held = deferred<Components>();
	let calls = 0;
	return {
		load: async (): Promise<Components> => {
			calls += 1;
			return held.promise;
		},
		finish: (components: Components) => held.resolve(components),
		calls: () => calls,
	};
}

/** Both of a web part's loaders, each held until the spec finishes it, and counted. */
export function heldLoads() {
	const student = heldLoader<StudentComponents>();
	const instructor = heldLoader<InstructorComponents>();
	return {
		student,
		instructor,
		loaders: { loadStudentComponents: student.load, loadInstructorComponents: instructor.load } satisfies FakeLoaders,
	};
}
