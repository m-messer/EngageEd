import { defineAsyncComponent, defineComponent, h } from "vue";

// MathsLatex for the question types' components, loaded on first use, as
// LazyRichText is: the registry brings every type's components into the
// student's pages, and KaTeX would otherwise be in the join and waiting
// pages' download.

/**
 * The LaTeX as typed, shown while MathsLatex loads and if it cannot: the
 * source is better than an empty row or an unnamed bar.
 */
const PlainLatex = defineComponent({
	props: {
		latex: { type: String, required: true },
		display: { type: Boolean, default: false },
	},
	setup(props) {
		return () => h(props.display ? "div" : "span", props.latex);
	},
});

/** MathsLatex, with the same props, loaded in its own chunk. */
export const LazyMathsLatex = defineAsyncComponent({
	loader: () => import("@/components/MathsLatex.vue"),
	loadingComponent: PlainLatex,
	errorComponent: PlainLatex,
	delay: 0,
});
