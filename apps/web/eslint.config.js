import vuetify from "eslint-config-vuetify/index.ts.mjs";

export default [
	...vuetify,
	// ADR-005: only RichText sets HTML from a string, and renderMarkdown has
	// sanitised it. Its dynamic element is always a native tag, so v-html on
	// it cannot overwrite a component's content.
	{
		files: ["**/*.vue"],
		rules: { "vue/no-v-html": "error" },
	},
	{
		files: ["src/components/RichText.vue"],
		rules: {
			"vue/no-v-html": "off",
			"vue/no-v-text-v-html-on-component": "off",
		},
	},
];
