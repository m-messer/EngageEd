import { HOST_KIT, type HostKit } from "@engageed/plugin-sdk/web";
import { config } from "@vue/test-utils";
import { defineComponent, h, type Component } from "vue";

/*
 * A host kit for the component specs: the app's own components are not in
 * this package, so each one this plugin's components use shows its
 * source as plain text, which is all these specs read.
 */

const sourceText: Component = defineComponent({
	props: { source: { type: String, default: "" }, inline: { type: Boolean, default: false } },
	setup: (props) => () => h("span", props.source),
});

const unused: Component = defineComponent({ setup: () => () => h("span") });

export const testHostKit: HostKit = {
	components: {
		RichText: sourceText,
		RichTextPreview: sourceText,
		MathsLatex: unused,
		MathInput: unused,
		MathsAnswer: unused,
		MathsAnswerFeedback: unused,
		GroupedResults: unused,
	},
	zodRule: (schema) => (value) => {
		const result = schema.safeParse(value) as { success: boolean; error?: { issues: { message: string }[] } };
		return result.success ? true : (result.error?.issues[0]?.message ?? "Invalid.");
	},
	previewAnswer: () => Promise.reject(new Error("The preview is not used by these specs.")),
};

/** Every mount in a spec gets the kit, as every component in the app does. */
export function provideTestHostKit(): void {
	Object.assign(config.global.provide, { [HOST_KIT]: testHostKit });
}

/** A stub that marks where the app's own component was used, so a spec can tell text that went through one. */
function marked(name: string): Component {
	return defineComponent({
		props: { source: { type: String, default: "" }, latex: { type: String, default: "" } },
		setup: (props) => () => h("span", { "data-kit": name }, props.source || props.latex),
	});
}

/**
 * A host kit whose rendering components all mark their output with
 * `data-kit`, for the specs that check a student's text never goes through
 * one (ADR-005): none of the plugin's own text may be rendered by them.
 */
export const markedHostKit: HostKit = {
	...testHostKit,
	components: {
		RichText: marked("RichText"),
		RichTextPreview: marked("RichTextPreview"),
		MathsLatex: marked("MathsLatex"),
		MathInput: marked("MathInput"),
		MathsAnswer: marked("MathsAnswer"),
		MathsAnswerFeedback: marked("MathsAnswerFeedback"),
		GroupedResults: marked("GroupedResults"),
	},
};

/** Mount options that give a component the marking kit instead of the default one. */
export const withMarkedKit = { provide: { [HOST_KIT as symbol]: markedHostKit } };
