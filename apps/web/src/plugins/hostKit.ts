/**
 * plugins/hostKit.ts
 *
 * What the app gives every question type's components (ADR-015), provided
 * to the whole app under HOST_KIT, so a type imports nothing of the app's.
 * Every component in it loads in a chunk of its own on first use, so the
 * join page carries none of them, nor KaTeX and markdown-it, until a student
 * joins and the page loads the ones students use ahead of time (see
 * `content/preload.ts`); RichTextPreview and GroupedResults, which only an
 * instructor's views use, never load on a student's page.
 */

import { previewAnswer } from "@/api/participants";
import {
	LazyGroupedResults,
	LazyMathInput,
	LazyMathsAnswer,
	LazyMathsAnswerFeedback,
	LazyRichTextPreview,
} from "@/components/kitComponents";
import { LazyMathsLatex } from "@/components/LazyMathsLatex";
import { LazyRichText } from "@/components/LazyRichText";
import { zodRule } from "@/validators/zodRule";
import type { HostKit } from "@engageed/plugin-sdk/web";
import { markRaw } from "vue";

type SchemaOfRule = Parameters<typeof zodRule>[0];

export const hostKit: HostKit = Object.freeze({
	components: markRaw({
		RichText: LazyRichText,
		RichTextPreview: LazyRichTextPreview,
		MathsLatex: LazyMathsLatex,
		MathInput: LazyMathInput,
		MathsAnswer: LazyMathsAnswer,
		MathsAnswerFeedback: LazyMathsAnswerFeedback,
		GroupedResults: LazyGroupedResults,
	}),
	// The kit takes any schema with safeParse; a zod schema's result has the shape the rule reads.
	zodRule: (schema: { safeParse(value: unknown): unknown }) => zodRule(schema as SchemaOfRule),
	previewAnswer: (request: { questionId: string, latex: string }, signal?: AbortSignal) =>
		previewAnswer(request.questionId, request.latex, signal ?? new AbortController().signal),
});
