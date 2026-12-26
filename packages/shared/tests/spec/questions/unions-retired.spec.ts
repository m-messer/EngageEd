import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as shared from "../../../src/index.js";

/*
 * F14, slice retire-unions (M2): the shared package lists no question type.
 * The discriminated unions over the first-party types, the private copies
 * of those types that fed them, QUESTION_TYPES and the summarise and feedback
 * functions that dispatched over them are gone; the envelopes in
 * questions/envelope.ts carry every question, answer, result and feedback,
 * and the plugin registry parses each type's own part. Before ADR-015's
 * PREVIEW_NOT_SUPPORTED, PREVIEW_NOT_MATHS said a question took no maths
 * answer; it goes too.
 *
 * The exports are read at run time so this file compiles whether or not
 * they exist.
 */

const here = dirname(fileURLToPath(import.meta.url));
const exported = shared as unknown as Record<string, unknown>;

const UNION_NAMES = [
	"questionSchema",
	"questionInputSchema",
	"studentQuestionSchema",
	"answerSchema",
	"questionResultsSchema",
	"questionFeedbackSchema",
];

const DISPATCH_NAMES = ["QUESTION_TYPES", "summariseResponses", "feedbackFor"];

interface ZodDefinition {
	type: string;
	discriminator?: string;
	shape?: Record<string, z.ZodType>;
	innerType?: z.ZodType;
	element?: z.ZodType;
	options?: z.ZodType[];
	in?: z.ZodType;
	out?: z.ZodType;
}

function definitionOf(schema: z.ZodType): ZodDefinition {
	return (schema as unknown as { _zod: { def: ZodDefinition } })._zod.def;
}

/**
 * Whether a schema is, or holds anywhere inside it, a union discriminated by
 * `type`, which is how a closed list of question types shows up.
 */
function holdsTypeUnion(schema: z.ZodType, seen = new Set<z.ZodType>()): boolean {
	if (seen.has(schema)) {
		return false;
	}
	seen.add(schema);
	const definition = definitionOf(schema);
	if (definition.type === "union" && definition.discriminator === "type") {
		return true;
	}
	const inner: z.ZodType[] = [
		...Object.values(definition.shape ?? {}),
		...(definition.options ?? []),
		...[definition.innerType, definition.element, definition.in, definition.out].filter(
			(candidate): candidate is z.ZodType => candidate instanceof z.ZodType,
		),
	];
	return inner.some((candidate) => holdsTypeUnion(candidate, seen));
}

describe("the shared package without the question unions (M2)", () => {
	it("has no private copy of a first-party type left in src/questions", () => {
		const legacy = readdirSync(join(here, "../../../src/questions")).filter((name) => name.startsWith("legacy-"));

		expect(legacy).toEqual([]);
	});

	it.each(UNION_NAMES)("exports no %s: the envelope beside it carries every type", (name) => {
		expect(exported[name]).toBeUndefined();
	});

	it.each(DISPATCH_NAMES)("exports no %s: the plugin registry dispatches by type", (name) => {
		expect(exported[name]).toBeUndefined();
	});

	it("exports no PREVIEW_NOT_MATHS, and PREVIEW_NOT_SUPPORTED in its place", () => {
		expect(exported.PREVIEW_NOT_MATHS).toBeUndefined();
		expect(exported.PREVIEW_NOT_SUPPORTED).toBe("Answers to this question can't be previewed.");
	});

	it("exports no schema that holds a union discriminated by type", () => {
		const unions = Object.entries(exported)
			.filter(([, value]) => value instanceof z.ZodType && holdsTypeUnion(value))
			.map(([name]) => name);

		expect(unions).toEqual([]);
	});

	it("finds a union discriminated by type wherever a schema holds one", () => {
		const union = z.discriminatedUnion("type", [z.object({ type: z.literal("a") }), z.object({ type: z.literal("b") })]);

		expect(holdsTypeUnion(z.object({ body: z.object({ items: z.array(union.nullable()) }) }))).toBe(true);
		expect(holdsTypeUnion(z.discriminatedUnion("status", [z.object({ status: z.literal("ok") })]))).toBe(false);
	});
});
