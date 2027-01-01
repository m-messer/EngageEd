/**
 * api/envelopes.ts
 *
 * Parses what the API sends about questions of any type (ADR-015). The
 * envelope in `@engageed/shared` checks the fields core owns; the rest is
 * the type's, which its plugin's shared schema checks when this app has the
 * plugin. A type this app does not have comes back as the envelope gave it,
 * so a shell can say it isn't installed instead of the whole call failing.
 */

import type { SharedPart } from "@engageed/plugin-sdk";
import {
	type AnswerEnvelope,
	answerEnvelopeSchema,
	type QuestionEnvelope,
	questionEnvelopeSchema,
	type QuestionFeedbackEnvelope,
	questionFeedbackEnvelopeSchema,
	type QuestionResultsEnvelope,
	questionResultsEnvelopeSchema,
	type StudentQuestionEnvelope,
	studentQuestionEnvelopeSchema,
} from "@engageed/shared";
import { awaitsBundledPart, loadQuestionTypes, questionType } from "@/question-types";

type Schemas = SharedPart["schemas"];

/** The installed plugin's schema of a kind for a type, or undefined when the type is not installed. */
function schemaFor(type: string, kind: keyof Schemas): Schemas[keyof Schemas] | undefined {
	return questionType(type)?.shared.schemas[kind];
}

/** The `type` of each value that has one, so the types a response names can be loaded before it is parsed. */
export function typesOf(...values: unknown[]): string[] {
	const types: string[] = [];
	for (const value of values) {
		const type = (value as { type?: unknown } | null | undefined)?.type;
		if (typeof type === "string") {
			types.push(type);
		}
	}
	return types;
}

/** Settles once the bundled parts of the types of `values` have loaded, so their schemas parse the values. */
export async function loadTypesOf(...values: unknown[]): Promise<void> {
	await loadQuestionTypes(typesOf(...values));
}

/**
 * Calls `parsed` with `values` once the bundled parts of their types have
 * loaded, at once when they all have. The synchronous path keeps pushes in
 * the order they arrive while nothing needs loading.
 */
export function whenTypesLoaded(values: unknown[], parsed: () => void): void {
	const types = typesOf(...values);
	if (awaitsBundledPart(types)) {
		void loadQuestionTypes(types).then(parsed);
	} else {
		parsed();
	}
}

/** A copy of `value` without the keys an envelope owns: what is left is the type's own part. */
function withoutKeys(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
	const own: Record<string, unknown> = { ...value };
	for (const key of keys) {
		delete own[key];
	}
	return own;
}

/** A copy of `value` with only the keys an envelope owns. */
function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
	const kept: Record<string, unknown> = {};
	for (const key of keys) {
		if (key in value) {
			kept[key] = value[key];
		}
	}
	return kept;
}

/**
 * Parses a value whose type's own fields sit beside the envelope's: the
 * envelope's fields with the envelope schema, then the rest with the
 * installed type's schema of `kind`. Throws when either refuses it.
 */
function parseBeside<Envelope extends { type: string } & Record<string, unknown>>(
	envelopeSchema: { shape: Record<string, unknown>, parse(value: unknown): Envelope },
	kind: keyof Schemas,
	value: unknown,
): Envelope {
	const envelope = envelopeSchema.parse(value);
	const schema = schemaFor(envelope.type, kind);
	if (!schema) {
		return envelope;
	}
	const keys = Object.keys(envelopeSchema.shape);
	const own = schema.parse(withoutKeys(envelope, keys)) as Record<string, unknown>;
	// The envelope's own fields last, so a type's schema can never change them.
	return { ...own, ...onlyKeys(envelope, keys) } as Envelope;
}

/** Parses a value whose type's own part is its `content`. Throws when either schema refuses it. */
function parseContent<Envelope extends { type: string, content: unknown }>(
	envelopeSchema: { parse(value: unknown): Envelope },
	kind: "content" | "studentContent",
	value: unknown,
): Envelope {
	const envelope = envelopeSchema.parse(value);
	const schema = schemaFor(envelope.type, kind);
	return schema ? { ...envelope, content: schema.parse(envelope.content) } : envelope;
}

/**
 * A stored question, as the instructor's calls return it. Content stored by
 * a newer version of its type's plugin (`needsNewerPlugin`) stays as it was
 * stored: the plugin here cannot read it, and nothing renders it (ADR-016).
 */
export function parseQuestion(value: unknown): QuestionEnvelope {
	const envelope = questionEnvelopeSchema.parse(value);
	return envelope.needsNewerPlugin ? envelope : parseContent(questionEnvelopeSchema, "content", envelope);
}

/** A question as a student sees it. */
export function parseStudentQuestion(value: unknown): StudentQuestionEnvelope {
	return parseContent(studentQuestionEnvelopeSchema, "studentContent", value);
}

/** A student's answer. */
export function parseAnswer(value: unknown): AnswerEnvelope {
	return parseBeside(answerEnvelopeSchema, "answer", value);
}

/** A question's results. */
export function parseResults(value: unknown): QuestionResultsEnvelope {
	return parseBeside(questionResultsEnvelopeSchema, "results", value);
}

/** One student's feedback. */
export function parseFeedback(value: unknown): QuestionFeedbackEnvelope {
	return parseBeside(questionFeedbackEnvelopeSchema, "feedback", value);
}

/** Whether a value parses with `parse`, without throwing. */
export function safely<Parsed>(parse: (value: unknown) => Parsed, value: unknown): { success: true, data: Parsed } | { success: false } {
	try {
		return { success: true, data: parse(value) };
	} catch {
		return { success: false };
	}
}
