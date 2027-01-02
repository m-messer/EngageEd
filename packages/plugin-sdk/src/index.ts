export * from "./errors.js";
export * from "./host-modules.js";
export * from "./manifest.js";
export * from "./plugin.js";
export * from "./registry.js";

/**
 * What a plugin builds its schemas, summariser and feedbacker from, re-exported
 * from core's shared contract so a plugin imports only the SDK: the fields
 * core owns on every question, result and feedback, the text helpers and normaliser, the id
 * schema input names its options and parts by, the stored checks and answer
 * groups (ADR-013), and the limits a plugin's schemas share with core.
 */
export {
	collapseWhitespace,
	feedbackBaseShape,
	feedbackVerdictSchema,
	hasBidiControls,
	hasControlCharacters,
	hasVisibleCharacter,
	idInputSchema,
	MAX_ANSWER_GROUPS,
	multilineText,
	normaliseText,
	optionalMultilineText,
	PREVIEW_LATEX_MAX_LENGTH,
	questionBaseShape,
	questionInputBaseShape,
	resultsBaseShape,
	studentQuestionBaseShape,
	type AnswerEvaluation,
	type AnswerGroup,
	type FeedbackVerdict,
	type PreviewAnswerResponse,
	type ResponseEntry,
	type TextNormalisation,
} from "@engageed/shared";
