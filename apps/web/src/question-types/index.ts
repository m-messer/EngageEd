/**
 * question-types/index.ts
 *
 * The web app's question-type registry, the counterpart of the one in
 * `@engageed/shared`. The question list and the editor shell look a type up
 * here and never name one. To add a type: write `./<type>/` (definition,
 * summary component, editor component) and add one line to `BUILT_IN` below.
 */

import { mathsExpression } from "./maths-expression";
import { mcq } from "./mcq";
import { stack } from "./stack";
import type { AnyQuestionTypeDefinition } from "./types";

export type { AnyQuestionTypeDefinition, QuestionTypeDefinition, StoredQuestionLike } from "./types";

const BUILT_IN: readonly AnyQuestionTypeDefinition[] = [
	mcq,
	mathsExpression,
	stack,
];

const registry = new Map<string, AnyQuestionTypeDefinition>(BUILT_IN.map((definition) => [definition.type, definition]));

/** The definition for a `type`, or `undefined` for one this app does not know. */
export function questionType(type: string): AnyQuestionTypeDefinition | undefined {
	return registry.get(type);
}

/** Every registered type, in registration order. */
export function questionTypes(): AnyQuestionTypeDefinition[] {
	return [...registry.values()];
}

/**
 * Adds a type at runtime and returns a function that removes it again. The
 * built-in types are registered above; this exists so tests can prove the
 * list and the editor shell work with a type they have never seen.
 */
export function registerQuestionType(definition: AnyQuestionTypeDefinition): () => void {
	registry.set(definition.type, definition);
	return () => {
		if (registry.get(definition.type) === definition) {
			registry.delete(definition.type);
		}
	};
}
