/**
 * plugins/vuetify.ts
 *
 * Framework documentation: https://vuetifyjs.com`
 */

// Styles
import "@mdi/font/css/materialdesignicons.css";
import "vuetify/styles";
import "@/styles/main.scss";

// Composables
import { createVuetify } from "vuetify";

// https://vuetifyjs.com/en/introduction/why-vuetify/#feature-guides
export default createVuetify({
	theme: {
		// "system" follows the device's prefers-color-scheme and switches when it
		// changes.
		defaultTheme: "system",
		themes: {
			// Vuetify's light defaults put white text on secondary #48a9a6 (2.8:1),
			// info #2196f3 (3.1:1), success #4caf50 (2.8:1) and warning #fb8c00
			// (2.4:1). Black text on those backgrounds measures 7.5:1, 6.7:1, 7.6:1
			// and 8.9:1. White on primary #1867c0 (5.6:1), white on error #b00020
			// (7.3:1) and #b00020 text on the white background and surface (7.3:1)
			// already pass, so they keep Vuetify's defaults.
			// A text field's resting label is drawn at high × medium emphasis
			// opacity: Vuetify's 0.6 gives #7a7a7a on the filled field (3.9:1, and
			// less while hovered). 0.68 gives #686868, 4.7:1 even while hovered.
			light: {
				colors: {
					"on-info": "#000000",
					"on-secondary": "#000000",
					"on-success": "#000000",
					"on-warning": "#000000",
				},
				variables: {
					"medium-emphasis-opacity": 0.68,
				},
			},
			// WCAG 2.2 AA wants 4.5:1 for text. Vuetify's dark defaults put white
			// text on primary and info #2196f3 (3.1:1), error #cf6679 (3.6:1),
			// warning #fb8c00 (2.4:1), success #4caf50 (2.8:1) and secondary
			// #54b6b2 (2.4:1), and #cf6679 text on dark fields measures as low as
			// 3.2:1. Black text on every coloured background, and a lighter error
			// colour for text on dark surfaces, keep each pair above 4.5:1.
			dark: {
				colors: {
					"on-primary": "#000000",
					error: "#ffb4ab",
					"on-error": "#000000",
					"on-info": "#000000",
					"on-secondary": "#000000",
					"on-success": "#000000",
					"on-warning": "#000000",
				},
			},
		},
	},
});
