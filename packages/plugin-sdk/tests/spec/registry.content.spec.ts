import { z } from "zod";
import { describe, expect, it } from "vitest";
import { createQuestionRegistry, type QuestionPlugin } from "../../src/index.js";
import { SHORT_TYPE, shortManifest, shortPlugin } from "../../src/testing.js";

/** Freezes a value and everything inside it, so a mutation throws. */
function deepFreeze<Value>(value: Value): Value {
	if (value !== null && typeof value === "object") {
		for (const inner of Object.values(value)) {
			deepFreeze(inner);
		}
		Object.freeze(value);
	}
	return value;
}

/**
 * A plugin whose content is at version 3, built from the short answer
 * fixture, whose upgrade steps record each call in `steps`. Version 1 is a
 * bare `{ answer }`, version 2 adds `{ answers }`, version 3 keeps only
 * `{ answers, upgradedFrom }`.
 */
function threeVersionPlugin(steps: string[]): QuestionPlugin {
	return {
		...shortPlugin,
		manifest: { ...shortManifest, id: "org.example.layered" },
		type: "org.example.layered",
		shared: {
			...shortPlugin.shared,
			schemas: {
				...shortPlugin.shared.schemas,
				content: z.object({ answers: z.array(z.string()).min(1), upgradedFrom: z.array(z.number()) }).strict(),
			},
			contentVersion: 3,
			upgrades: {
				2: (content) => {
					steps.push("2 to 3");
					const stored = content as { answers: string[]; upgradedFrom: number[] };
					return { answers: stored.answers, upgradedFrom: [...stored.upgradedFrom, 2] };
				},
				1: (content) => {
					steps.push("1 to 2");
					const stored = content as { answer: string };
					return { answers: [stored.answer], upgradedFrom: [1] };
				},
			},
		},
	};
}

describe("readContent: upgrade on read (R3)", () => {
	it("parses content stored at the plugin's own version with its content schema", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.readContent(SHORT_TYPE, 2, { answers: ["Paris", "paris, France"] })).toEqual({
			status: "ok",
			value: { answers: ["Paris", "paris, France"] },
		});
	});

	it("upgrades content stored at an older version before parsing it", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.readContent(SHORT_TYPE, 1, { answer: "Paris" })).toEqual({ status: "ok", value: { answers: ["Paris"] } });
	});

	it("runs every step from the stored version up, each once and in order", () => {
		const steps: string[] = [];
		const registry = createQuestionRegistry([threeVersionPlugin(steps)]);

		const lookup = registry.readContent("org.example.layered", 1, { answer: "Paris" });

		expect(steps).toEqual(["1 to 2", "2 to 3"]);
		expect(lookup).toEqual({ status: "ok", value: { answers: ["Paris"], upgradedFrom: [1, 2] } });
	});

	it("runs only the steps above the stored version", () => {
		const steps: string[] = [];
		const registry = createQuestionRegistry([threeVersionPlugin(steps)]);

		const lookup = registry.readContent("org.example.layered", 2, { answers: ["Paris"], upgradedFrom: [] });

		expect(steps).toEqual(["2 to 3"]);
		expect(lookup).toEqual({ status: "ok", value: { answers: ["Paris"], upgradedFrom: [2] } });
	});

	it("runs no step for content stored at the current version", () => {
		const steps: string[] = [];
		const registry = createQuestionRegistry([threeVersionPlugin(steps)]);

		registry.readContent("org.example.layered", 3, { answers: ["Paris"], upgradedFrom: [] });

		expect(steps).toEqual([]);
	});

	it("parses the upgraded content with the content schema, refusing it when the schema does", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		const lookup = registry.readContent(SHORT_TYPE, 1, { answer: "   " });

		expect(lookup).toEqual({ status: "invalid", issues: ["An accepted answer can't be empty."] });
	});

	it("never mutates the stored content it is given", () => {
		const registry = createQuestionRegistry([shortPlugin]);
		const stored = deepFreeze({ answer: "Paris" });
		const current = deepFreeze({ answers: [" Paris "] });

		const fromOld = registry.readContent(SHORT_TYPE, 1, stored);
		const fromCurrent = registry.readContent(SHORT_TYPE, 2, current);

		expect(fromOld.status).toBe("ok");
		expect(fromCurrent).toEqual({ status: "ok", value: { answers: ["Paris"] } });
		expect(stored).toEqual({ answer: "Paris" });
		expect(current).toEqual({ answers: [" Paris "] });
	});
});

describe("readContent: content it cannot read (R3)", () => {
	it("gives invalid with the schema's messages when the content schema refuses the content", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.readContent(SHORT_TYPE, 2, { answers: [] })).toEqual({
			status: "invalid",
			issues: ["A short answer question needs at least one accepted answer."],
		});
	});

	it("gives invalid when the stored version is above the plugin's", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		const lookup = registry.readContent(SHORT_TYPE, 3, { answers: ["Paris"] });

		expect(lookup.status).toBe("invalid");
	});

	it.each([0, -1])("gives invalid when the stored version is %d, below 1", (contentVersion) => {
		const registry = createQuestionRegistry([shortPlugin]);

		const lookup = registry.readContent(SHORT_TYPE, contentVersion, { answers: ["Paris"] });

		expect(lookup.status).toBe("invalid");
	});

	it("gives unavailable for a type no plugin has", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.readContent("hologram", 1, { answers: ["Paris"] })).toEqual({ status: "unavailable" });
	});

	it("never throws, even when an upgrade step throws on content it cannot read", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		// The short plugin's step from version 1 reads `answer` from the stored content, so null makes it throw.
		const lookup = registry.readContent(SHORT_TYPE, 1, null);

		expect(lookup.status).toBe("invalid");
	});
});

describe("parseContentInput (R4)", () => {
	it("gives what the type's input schema parses", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.parseContentInput(SHORT_TYPE, { answers: [" Paris "] })).toEqual({ status: "ok", value: { answers: ["Paris"] } });
	});

	it("gives invalid with the input schema's messages when it refuses the content", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.parseContentInput(SHORT_TYPE, { answers: [] })).toEqual({
			status: "invalid",
			issues: ["A short answer question needs at least one accepted answer."],
		});
	});

	it("gives unavailable for a type no plugin has", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.parseContentInput("hologram", { answers: ["Paris"] })).toEqual({ status: "unavailable" });
	});
});

describe("parseAnswer (R4)", () => {
	it("parses the fields beside type with the plugin's answer schema and gives them back with the type", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		// The short answer schema is strict, so it refuses `type` if the registry hands it over.
		expect(registry.parseAnswer({ type: SHORT_TYPE, text: "  Paris " })).toEqual({ status: "ok", value: { type: SHORT_TYPE, text: "Paris" } });
	});

	it("gives invalid with the answer schema's messages when it refuses the fields", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.parseAnswer({ type: SHORT_TYPE, text: "   " })).toEqual({ status: "invalid", issues: ["Type an answer."] });
	});

	it("gives invalid for an answer with no type", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.parseAnswer({ text: "Paris" }).status).toBe("invalid");
	});

	it.each([
		["a number", 42],
		["null", null],
		["an array", [SHORT_TYPE]],
		["an object", { name: SHORT_TYPE }],
	])("gives invalid for an answer whose type is %s", (_description, type) => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.parseAnswer({ type, text: "Paris" }).status).toBe("invalid");
	});

	it.each([
		["null", null],
		["a string", "Paris"],
		["a number", 42],
		["an array", ["Paris"]],
	])("gives invalid for an answer that is %s, not an object", (_description, answer) => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.parseAnswer(answer).status).toBe("invalid");
	});

	it("gives unavailable for an answer of a type no plugin has", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.parseAnswer({ type: "hologram", text: "Paris" })).toEqual({ status: "unavailable" });
	});

	it("never mutates the answer it is given", () => {
		const registry = createQuestionRegistry([shortPlugin]);
		const answer = deepFreeze({ type: SHORT_TYPE, text: " Paris " });

		const lookup = registry.parseAnswer(answer);

		expect(lookup.status).toBe("ok");
		expect(answer).toEqual({ type: SHORT_TYPE, text: " Paris " });
	});
});
