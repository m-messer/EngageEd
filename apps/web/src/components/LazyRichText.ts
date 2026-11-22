import { defineAsyncComponent, defineComponent, h } from "vue";

// RichText for the student's pages, loaded on first use: KaTeX and
// markdown-it would otherwise more than double the join and waiting pages'
// download, which a student pays on a phone before any question opens. The
// question types' components use it too, even those only instructors see,
// because the registry brings every one of them into the student's pages.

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

/** RichText, with the same props, loaded in its own chunk. */
export const LazyRichText = defineAsyncComponent({
	loader: () => import("@/components/RichText.vue"),
	loadingComponent: PlainText,
	errorComponent: PlainText,
	delay: 0,
});
