import { HOST_KIT, type HostKit } from "@engageed/plugin-sdk/web";
import { config } from "@vue/test-utils";
import { defineComponent, h, type Component } from "vue";

/*
 * A host kit for the component specs: the app's own components are not in
 * this package, so each one the multiple-choice components use shows its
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
	previewAnswer: () => Promise.reject(new Error("The preview is not used by multiple choice.")),
};

/** Every mount in a spec gets the kit, as every component in the app does. */
export function provideTestHostKit(): void {
	Object.assign(config.global.provide, { [HOST_KIT]: testHostKit });
}
