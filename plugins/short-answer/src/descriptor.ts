/** The plugin's id, which is also its question type (ADR-015). */
export const SHORT_ANSWER_TYPE = "io.github.m-messer.engageed.short-answer";

/**
 * What the web app knows of the plugin before its web part has loaded (F18a):
 * its type and the label of its "Add a question" menu entry. Plain data that
 * imports nothing, so the first load holds only this and not the plugin's
 * schemas or components.
 */
export const shortAnswerDescriptor = { type: SHORT_ANSWER_TYPE, label: "Short answer" };
