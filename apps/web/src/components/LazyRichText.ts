import { defineAsyncComponent, defineComponent, h } from "vue";
import { loadOnce } from "@/content/loadOnce";

// RichText for the student's pages, loaded on first use: KaTeX and
// markdown-it would otherwise more than double the join and waiting pages'
// download, which a student pays on a phone before any question opens. It is
// the host kit's RichText, which the question types' components use, and the
// student's page loads it ahead of time on joining, with the types' own code.

/**
 * The question text as typed, shown while RichText loads and if it cannot:
 * plain text is better than an empty prompt or an unnamed radio.
 */
const PlainText = defineComponent({
	props: {
		source: { type: String, required: true },
		inline: { type: Boolean, default: false },
	},
	setup(props) {
		return () => h(props.inline ? "span" : "div", { class: "text-pre-wrap" }, props.source);
	},
});

/** Loads RichText's chunk once, however many callers ask at the same time (see `loadOnce`). */
export const loadRichText = loadOnce(() => import("@/components/RichText.vue"));

/** RichText, with the same props, loaded in its own chunk. */
export const LazyRichText = defineAsyncComponent({
	loader: loadRichText,
	loadingComponent: PlainText,
	errorComponent: PlainText,
	delay: 0,
});
