import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { shortManifest, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import type { QuestionEnvelope } from "@engageed/shared";
import { QuestionTypeUnavailableError } from "../../../src/services/questions";
import { toStudentQuestion } from "../../../src/services/responses";

/*
 * A question on screen reaches a student only as its plugin's student
 * content, and that content is parsed with the plugin's own studentContent
 * schema before it leaves the server (ADR-011, ADR-015), so a plugin whose
 * toStudentContent leaks the stored answers never sends them. These plugins
 * leak on purpose: one whose schema strips what it does not list, and the
 * short answer plugin, whose strict schema refuses it.
 */

const LEAKY_TYPE = "org.example.short-leaky";

/** The short answer type, but its toStudentContent hands back the stored content with a verdict added. */
function leaking<Plugin extends ServerQuestionPlugin>(plugin: Plugin): Plugin {
	return {
		...plugin,
		server: {
			...plugin.server,
			toStudentContent: (content: unknown) => ({ ...(content as object), correct: true }),
		},
	};
}

/** Its student content schema lists nothing, and strips what it does not list. */
const leakyStripped = leaking({
	...shortPlugin,
	manifest: { ...shortManifest, id: LEAKY_TYPE },
	type: LEAKY_TYPE,
	shared: { ...shortPlugin.shared, schemas: { ...shortPlugin.shared.schemas, studentContent: z.object({}) } },
} as unknown as ServerQuestionPlugin);

/** The short answer plugin as it is: its strict student content schema refuses any key. */
const leakyRefused = leaking(shortPlugin as unknown as ServerQuestionPlugin);

/** A short answer question on screen, as the store reads it from the pinned version. */
function shown(type: string): QuestionEnvelope {
	return {
		id: "6f1c1c3e-2b7a-4d0a-9d3e-0c9a4b0e5f11",
		collectionId: "0b5e7c52-8d0f-4f3a-a1c2-7e9d6b4a3f20",
		type,
		prompt: "What is the capital of France?",
		content: { answers: ["Paris"] },
		explanation: "",
		revealOnClose: false,
		position: 0,
		hasResponses: false,
		inUse: true,
		createdAt: "2026-12-21T10:00:00.000Z",
		updatedAt: "2026-12-21T10:00:00.000Z",
	};
}

describe("toStudentQuestion", () => {
	it("sends what the plugin's student content schema makes of its toStudentContent, never the stored answers", () => {
		const question = toStudentQuestion(leakyStripped, shown(LEAKY_TYPE), () => undefined);

		expect(question).toEqual({
			id: shown(LEAKY_TYPE).id,
			type: LEAKY_TYPE,
			prompt: "What is the capital of France?",
			content: {},
		});
		expect(JSON.stringify(question)).not.toMatch(/answers|correct|Paris/);
	});

	it("refuses, as a type that is not installed, content the plugin's own schema refuses", () => {
		const call = () => toStudentQuestion(leakyRefused, shown(shortPlugin.type), () => undefined);

		expect(call).toThrow(QuestionTypeUnavailableError);
	});

	it("logs the refusal naming the plugin and where its content went wrong, never the content", () => {
		const logged: string[] = [];

		expect(() => toStudentQuestion(leakyRefused, shown(shortPlugin.type), (message) => logged.push(message))).toThrow();

		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain(shortPlugin.manifest.id);
		expect(logged[0]).toContain("studentContent");
		expect(logged[0]).not.toMatch(/Paris|true/);
	});
});

describe("toStudentQuestion with the multiple choice plugin", () => {
	const mcq = mcqServerPlugin as unknown as ServerQuestionPlugin;

	/** A multiple choice question on screen, with one option marked correct. */
	const shownMcq: QuestionEnvelope = {
		...shown(mcq.type),
		prompt: "Which city is the capital of France?",
		content: {
			allowMultiple: false,
			options: [
				{ id: "2b0f8f9e-4f0a-4c8e-9a51-6c1f0d3b7a01", text: "Paris", correct: true },
				{ id: "2b0f8f9e-4f0a-4c8e-9a51-6c1f0d3b7a02", text: "Lyon", correct: false },
			],
		},
	};

	it("sends each option's id and text, and never which options are correct", () => {
		const question = toStudentQuestion(mcq, shownMcq, () => undefined);

		expect(question.content).toEqual({
			allowMultiple: false,
			options: [
				{ id: "2b0f8f9e-4f0a-4c8e-9a51-6c1f0d3b7a01", text: "Paris" },
				{ id: "2b0f8f9e-4f0a-4c8e-9a51-6c1f0d3b7a02", text: "Lyon" },
			],
		});
		expect(JSON.stringify(question)).not.toContain("correct");
	});
});
