import { DEFAULT_MAX_GROUPS } from "@engageed/plugin-sdk/maths";
import { defineServerPlugin } from "@engageed/plugin-sdk/server";
import { z } from "zod";
import { createMathsExpressionChecker, MATHS_EXPRESSION_TRANSPORTS, type MathsExpressionCheckSettings } from "./checker.js";
import { mathsExpressionPlugin, type MathsExpressionTypes } from "./index.js";

export type { MathsExpressionCheckSettings };

/**
 * The maths expression checker's configuration, from its
 * `CHECKER_MATHS_EXPRESSION_*` variables. The defaults work under the compose
 * stack's published ports: the checks' pool, and the preview pool of its own
 * (ADR-014). Not strict: core hands it every `CHECKER_MATHS_EXPRESSION_*`
 * variable, so a key it does not know is dropped.
 */
const optionsSchema = z.object({
	URL: z.url().default("http://localhost:8090"),
	TRANSPORT: z.enum(MATHS_EXPRESSION_TRANSPORTS).default("lambda-emulator"),
	PREVIEW_URL: z.url().default("http://localhost:8092"),
	PREVIEW_TRANSPORT: z.enum(MATHS_EXPRESSION_TRANSPORTS).default("lambda-emulator"),
});

type MathsExpressionOptions = z.infer<typeof optionsSchema>;

/**
 * A maths expression question on the server. Whether an answer is right is
 * the checker's business, in the worker after the answer is stored; the API
 * only stores the accepted answers and has the checker read each of them on
 * save.
 */
export const mathsExpressionServerPlugin = defineServerPlugin<
	MathsExpressionTypes,
	MathsExpressionCheckSettings,
	MathsExpressionOptions
>({
	...mathsExpressionPlugin,
	server: {
		toStoredContent(input) {
			// The whole content is replaced, so a replace that leaves maxGroups out goes back to the default.
			return { acceptedAnswers: [...input.acceptedAnswers], maxGroups: input.maxGroups ?? DEFAULT_MAX_GROUPS };
		},

		toStudentContent() {
			// Built afresh rather than copied, so no accepted answer can slip through.
			return {};
		},

		validateAnswer() {
			// The answer schema has already applied the LaTeX rules, and correctness waits for the checker.
		},
	},
	checked: {
		envName: "MATHS_EXPRESSION",
		options: optionsSchema,

		createChecker(options, purpose) {
			if (purpose === "preview") {
				return createMathsExpressionChecker({ url: options.PREVIEW_URL, transport: options.PREVIEW_TRANSPORT });
			}
			return createMathsExpressionChecker({ url: options.URL, transport: options.TRANSPORT });
		},

		referencesToCheck(input) {
			return {
				references: input.acceptedAnswers.map((value, index) => ({ value, name: `accepted answer ${index + 1}` })),
				settings: {},
			};
		},

		previewSettings() {
			return {};
		},

		toCheckRequest(content, answer) {
			// Correct when equivalent to any accepted answer, so all of them, in order.
			return { references: [...content.acceptedAnswers], response: answer.latex, settings: {} };
		},
	},
});
