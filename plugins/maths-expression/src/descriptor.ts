/** The plugin's id, which is also its question type (ADR-015). */
export const MATHS_EXPRESSION_TYPE = "io.github.m-messer.engageed.maths-expression";

/**
 * What the web app knows of the plugin before its web part has loaded (F18a):
 * its type and the label of its "Add a question" menu entry. Plain data that
 * imports nothing, so the first load holds only this and not the plugin's
 * schemas or components.
 */
export const mathsExpressionDescriptor = { type: MATHS_EXPRESSION_TYPE, label: "Maths expression" };
