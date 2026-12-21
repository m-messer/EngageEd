import { type Component, defineComponent, h, ref, shallowRef } from "vue";
import { loadOnce } from "@/content/loadOnce";

// The host kit's components that only question types use (ADR-015), each in
// a chunk of its own, so the join page carries none of them, nor the Vuetify
// components they use. A student's page loads the ones a type's student
// components use ahead of time on joining (see `content/preload.ts`), and
// never the ones only an instructor's views use (RichTextPreview in the
// editors, GroupedResults in the results); an instructor's page loads each
// when a type first shows one. RichText and MathsLatex have lazy wrappers of their own, which
// show the source as plain text while they load.

/**
 * A component whose code loads on first use or by `preload`, with the same
 * props and events. Unlike an async component, once its code has loaded it
 * renders at once, so a question preloaded on joining shows whole the moment
 * it opens.
 */
function preloadable(name: string, load: () => Promise<{ default: Component }>) {
	const loaded = shallowRef<Component>();
	const preload = loadOnce(async () => {
		loaded.value = (await load()).default;
	});
	const component = defineComponent({
		name,
		inheritAttrs: false,
		setup(_props, { attrs, slots }) {
			const failed = ref(false);
			if (!loaded.value) {
				preload().catch(() => {
					failed.value = true;
				});
			}
			return () => {
				if (loaded.value) {
					return h(loaded.value, attrs, slots);
				}
				return failed.value ? h("p", { class: "text-body-1" }, "This part of the page could not be loaded. Reload the page to try again.") : null;
			};
		},
	});
	return { component, preload };
}

const richTextPreview = preloadable("LazyRichTextPreview", () => import("@/components/RichTextPreview.vue"));
const mathInput = preloadable("LazyMathInput", () => import("@/components/MathInput.vue"));
const mathsAnswer = preloadable("LazyMathsAnswer", () => import("@/components/MathsAnswer.vue"));
const mathsAnswerFeedback = preloadable("LazyMathsAnswerFeedback", () => import("@/components/MathsAnswerFeedback.vue"));
const groupedResults = preloadable("LazyGroupedResults", () => import("@/components/GroupedResults.vue"));

export const LazyRichTextPreview = richTextPreview.component;
export const LazyMathInput = mathInput.component;
export const LazyMathsAnswer = mathsAnswer.component;
export const LazyMathsAnswerFeedback = mathsAnswerFeedback.component;
export const LazyGroupedResults = groupedResults.component;

/** Loads the ones only an instructor's views use; resolves once all have settled, and never rejects. */
export async function preloadInstructorKitComponents(): Promise<void> {
	await Promise.allSettled([richTextPreview, groupedResults].map((kitComponent) => kitComponent.preload()));
}

/** Loads the ones a type's student components use; resolves once all have settled, and never rejects. */
export async function preloadStudentKitComponents(): Promise<void> {
	await Promise.allSettled([mathInput, mathsAnswer, mathsAnswerFeedback].map((kitComponent) => kitComponent.preload()));
}
