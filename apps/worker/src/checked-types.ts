import type { CheckedQuestionType, CheckerSettingsByType, CheckRequest } from "@engageed/checkers";
import { mathsExpressionAnswerSchema, mathsExpressionContentSchema, stackAnswerSchema, stackContentSchema } from "@engageed/shared";

/*
 * What the worker's evaluate job needs from each question type with a
 * checker (ADR-012, ADR-013): the check request for an answer, from the
 * version's stored content and the stored answer, each parsed with the
 * type's own schema. The mapped type makes a checked type without an entry
 * a compile error.
 */

/** The check of a stored answer to a question of the type, or undefined when the content or the answer does not parse. */
type ToCheckRequest<Type extends CheckedQuestionType> = (
	content: unknown,
	answer: unknown,
) => CheckRequest<CheckerSettingsByType[Type]> | undefined;

export const checkedTypes: { readonly [Type in CheckedQuestionType]: ToCheckRequest<Type> } = {
	mathsExpression(content, answer) {
		const parsedContent = mathsExpressionContentSchema.safeParse(content);
		const parsedAnswer = mathsExpressionAnswerSchema.safeParse(answer);
		if (!parsedContent.success || !parsedAnswer.success) {
			return undefined;
		}
		// Correct when equivalent to any accepted answer, so all of them, in order.
		return { references: parsedContent.data.acceptedAnswers, response: parsedAnswer.data.latex, settings: {} };
	},

	stack(content, answer) {
		const parsedContent = stackContentSchema.safeParse(content);
		const parsedAnswer = stackAnswerSchema.safeParse(answer);
		if (!parsedContent.success || !parsedAnswer.success) {
			return undefined;
		}
		// The teacher answer alone, under the answer test the instructor chose.
		return {
			references: [parsedContent.data.teacherAnswer],
			response: parsedAnswer.data.latex,
			settings: { answerTest: parsedContent.data.answerTest },
		};
	},
};

/** Whether a stored question type has a checker. */
export function isCheckedType(type: string): type is CheckedQuestionType {
	return Object.prototype.hasOwnProperty.call(checkedTypes, type);
}
