import type { PluginManifest } from "@engageed/plugin-sdk";
import { SHORT_ANSWER_TYPE } from "./schemas.js";

export * from "./normalise.js";
export * from "./schemas.js";

export const shortAnswerManifest: PluginManifest = {
	id: SHORT_ANSWER_TYPE,
	name: "Short answer",
	version: "1.0.0",
	requires: "^1.0.0",
	publisher: "EngageEd",
	licence: "AGPL-3.0-or-later",
	homepage: "https://github.com/m-messer/EngageEd",
	maturity: "stable",
};
