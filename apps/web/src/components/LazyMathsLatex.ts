import { defineAsyncComponent, defineComponent, h } from "vue";
import { loadOnce } from "@/content/loadOnce";

// MathsLatex for the question types' components, loaded on first use, as
// LazyRichText is: it is the host kit's MathsLatex, and KaTeX would otherwise
// be in the join and waiting pages' download. The student's page loads it
// ahead of time on joining, with the types' own code.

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

/** Loads MathsLatex's chunk once, however many callers ask at the same time (see `loadOnce`). */
export const loadMathsLatex = loadOnce(() => import("@/components/MathsLatex.vue"));

/** MathsLatex, with the same props, loaded in its own chunk. */
export const LazyMathsLatex = defineAsyncComponent({
	loader: loadMathsLatex,
	loadingComponent: PlainLatex,
	errorComponent: PlainLatex,
	delay: 0,
});
