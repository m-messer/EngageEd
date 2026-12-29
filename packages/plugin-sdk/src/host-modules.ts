/*
 * What an installed plugin's code may import (ADR-016). The host gives it its
 * own copies, so a plugin shares the app's Vue, its Vuetify and the SDK's
 * classes; an archive carries everything else it uses, zod included. The
 * archive's build leaves these out of the bundles, an install refuses code
 * that imports anything else, and the web app's build makes each browser
 * module available to a plugin it has never seen.
 */

/** Vuetify's public components, by folder. `packages/plugins` holds the list to the Vuetify the app is built with. */
const VUETIFY_COMPONENTS = [
	"VAlert", "VApp", "VAppBar", "VAutocomplete", "VAvatar", "VBadge", "VBanner", "VBottomNavigation",
	"VBottomSheet", "VBreadcrumbs", "VBtn", "VBtnGroup", "VBtnToggle", "VCalendar", "VCard", "VCarousel",
	"VCheckbox", "VChip", "VChipGroup", "VCode", "VColorPicker", "VCombobox", "VConfirmEdit", "VCounter",
	"VDataIterator", "VDataTable", "VDatePicker", "VDefaultsProvider", "VDialog", "VDivider", "VEmptyState",
	"VExpansionPanel", "VFab", "VField", "VFileInput", "VFooter", "VForm", "VGrid", "VHotkey", "VHover",
	"VIcon", "VImg", "VInfiniteScroll", "VInput", "VItemGroup", "VKbd", "VLabel", "VLayout", "VLazy", "VList",
	"VLocaleProvider", "VMain", "VMenu", "VMessages", "VNavigationDrawer", "VNoSsr", "VNumberInput",
	"VOtpInput", "VOverlay", "VPagination", "VParallax", "VProgressCircular", "VProgressLinear", "VRadio",
	"VRadioGroup", "VRangeSlider", "VRating", "VResponsive", "VSelect", "VSelectionControl",
	"VSelectionControlGroup", "VSheet", "VSkeletonLoader", "VSlideGroup", "VSlider", "VSnackbar",
	"VSnackbarQueue", "VSparkline", "VSpeedDial", "VStepper", "VSwitch", "VSystemBar", "VTable", "VTabs",
	"VTextField", "VTextarea", "VThemeProvider", "VTimePicker", "VTimeline", "VToolbar", "VTooltip",
	"VTreeview", "VValidation", "VVirtualScroll", "VWindow", "transitions",
];

/** The modules the host gives a plugin's code in the browser. */
export const WEB_HOST_MODULES: readonly string[] = Object.freeze([
	"vue",
	"@engageed/plugin-sdk",
	"@engageed/plugin-sdk/web",
	"@engageed/plugin-sdk/maths",
	"vuetify",
	...VUETIFY_COMPONENTS.map((name) => `vuetify/components/${name}`),
]);

/**
 * The modules the host gives a plugin's code in the API and the worker. Of
 * Node's own only `node:crypto`, for making ids: a plugin's parts are pure
 * functions over data. This keeps a plugin honest, it does not confine it,
 * as its code still runs with the process's privileges.
 */
export const SERVER_HOST_MODULES: readonly string[] = Object.freeze([
	"@engageed/plugin-sdk",
	"@engageed/plugin-sdk/server",
	"@engageed/plugin-sdk/maths",
	"node:crypto",
]);

/** Whether the host gives a plugin's browser code this module. */
export function isWebHostModule(specifier: string): boolean {
	return WEB_HOST_MODULES.includes(specifier);
}

/** Whether the host gives a plugin's server code this module. */
export function isServerHostModule(specifier: string): boolean {
	return SERVER_HOST_MODULES.includes(specifier);
}
