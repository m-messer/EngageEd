import { DEFAULT_MAX_GROUPS } from "@engageed/plugin-sdk/maths";
import { defineServerPlugin } from "@engageed/plugin-sdk/server";
import { z } from "zod";
import { createStackChecker, type StackCheckSettings } from "./checker.js";
import { stackPlugin, type StackTypes } from "./index.js";

export type { StackCheckSettings };

/**
 * The STACK checker's configuration, from its `CHECKER_STACK_*` variables:
 * the STACK API's base URL, which works under the compose stack's published
 * port by default. Checks and previews share it. Not strict: core hands it
 * every `CHECKER_STACK_*` variable, among them the compose stack's
 * `CHECKER_STACK_TEST_PORT`, so a key it does not know is dropped.
 */
const optionsSchema = z.object({
	URL: z.url().default("http://localhost:8091"),
});

type StackOptions = z.infer<typeof optionsSchema>;

/**
 * A STACK question on the server. Whether an answer is right is the STACK
 * checker's business, in the worker after the answer is stored, under the
 * answer test the instructor chose; the API only stores the teacher answer
 * and the answer test, and has the checker read the teacher answer on save.
 */
export const stackServerPlugin = defineServerPlugin<StackTypes, StackCheckSettings, StackOptions>({
	...stackPlugin,
	server: {
		toStoredContent(input) {
			// Built field by field, so nothing beyond the contract is stored, and the
			// whole content is replaced, so a replace that leaves maxGroups out goes
			// back to the default.
			return { teacherAnswer: input.teacherAnswer, answerTest: input.answerTest, maxGroups: input.maxGroups ?? DEFAULT_MAX_GROUPS };
		},

		toStudentContent() {
			// Built afresh rather than copied, so neither the teacher answer nor the answer test can slip through.
			return {};
		},

		validateAnswer() {
			// The answer schema has already applied the LaTeX rules, and correctness waits for the checker.
		},
	},
	checked: {
		envName: "STACK",
		options: optionsSchema,

		createChecker(options) {
			return createStackChecker({ url: options.URL });
		},

		referencesToCheck(input) {
			return {
				references: [{ value: input.teacherAnswer, name: "the teacher answer" }],
				// Algebraic equivalence, whatever test the instructor chose: the save
				// only asks whether STACK can read the teacher answer. FacForm and
				// Expanded judge how an answer is written, so a teacher answer such as
				// an unfactored expression under FacForm would fail against itself
				// although it is a fine teacher answer.
				settings: { answerTest: "AlgEquiv" },
			};
		},

		previewSettings(content) {
			// The answer test the instructor chose, which the worker reads the answer with as well.
			return { answerTest: content.answerTest };
		},

		toCheckRequest(content, answer) {
			// The teacher answer alone, under the answer test the instructor chose.
			return { references: [content.teacherAnswer], response: answer.latex, settings: { answerTest: content.answerTest } };
		},
	},
});
