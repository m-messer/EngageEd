/**
 * plugins/vuetify.ts
 *
 * Framework documentation: https://vuetifyjs.com`
 */

// Styles
import "@mdi/font/css/materialdesignicons.css";
import "vuetify/styles";

// Composables
import { createVuetify } from "vuetify";

// https://vuetifyjs.com/en/introduction/why-vuetify/#feature-guides
export default createVuetify({
	theme: {
		defaultTheme: "dark",
		themes: {
			// WCAG 2.2 AA wants 4.5:1 for text. Vuetify's dark defaults put white
			// on primary #2196f3 (3.1:1) and on error #cf6679 (3.6:1), and
			// #cf6679 text on dark fields measures as low as 3.2:1. Dark text on
			// the coloured backgrounds, and a lighter error colour for text on
			// dark surfaces, keep every pair above 4.5:1.
			dark: {
				colors: {
					"on-primary": "#000000",
					error: "#ffb4ab",
					"on-error": "#000000",
				},
			},
		},
	},
});
