import { z } from "zod";
import { hasBidiControls, hasControlCharacters, hasVisibleCharacter } from "./text.js";

/*
 * The LaTeX a student's preview request carries (ADR-014). Core owns the
 * preview route, so it checks the LaTeX itself, by the same rule as a
 * student's answer in the plugin SDK's maths kit (`mathsLatexSchema` in
 * `@engageed/plugin-sdk/maths`), which depends on this package and so cannot
 * be imported here. The kit's spec checks that the two agree. Not exported
 * from the package: plugins take the rule from the kit.
 */

/** The longest LaTeX a student's answer may be. */
export const ANSWER_LATEX_MAX_LENGTH = 500;

const REQUIRED = "You must enter an answer.";

/**
 * A student's answer as LaTeX: trimmed, with something visible in it, at most
 * `ANSWER_LATEX_MAX_LENGTH` characters and no control or text-direction
 * characters.
 */
export const answerLatexSchema = z
	.string({ error: REQUIRED })
	.trim()
	.min(1, REQUIRED)
	.max(ANSWER_LATEX_MAX_LENGTH, `The answer must be at most ${ANSWER_LATEX_MAX_LENGTH} characters long.`)
	.refine((latex) => hasVisibleCharacter(latex), REQUIRED)
	.refine((latex) => !hasControlCharacters(latex), "The maths cannot contain control characters.")
	.refine((latex) => !hasBidiControls(latex), "The maths cannot contain text-direction control characters.");
