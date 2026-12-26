import { describe, expect, it } from "vitest";
import { createQuestionRegistry, PluginRegistryError, type QuestionPlugin } from "../../src/index.js";
import { RESERVED_CHECKER_VARIABLES } from "../../src/server.js";
import {
	SHORT_CHECKED_TYPE,
	SHORT_TYPE,
	shortCheckedInsideEnvName,
	shortCheckedPlugin,
	shortCheckedSharingEnvName,
	shortCheckedWithoutCheckRequest,
	shortCheckedWithReservedEnvName,
	shortPlugin,
	shortWithAnswerSchemaThatIsNotOne,
	shortWithoutFeedbacker,
	shortWithoutStudentContent,
} from "../../src/testing.js";

/**
 * The boot checks on the shape of a plugin's parts and on its checker's
 * configuration name: a plugin whose parts are missing a function or a
 * schema, or whose checker would read another's variables, is refused at
 * start rather than failing on the first request that reaches it.
 */

/** Builds a registry that must be refused and gives the error it was refused with. */
function refusal(plugins: readonly QuestionPlugin[]): PluginRegistryError {
	let thrown: unknown;
	try {
		createQuestionRegistry(plugins);
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(PluginRegistryError);
	return thrown as PluginRegistryError;
}

/** Checks that a refusal names the plugin by its id, in the message and in `pluginId`. */
function expectNamed(error: PluginRegistryError, pluginId: string): void {
	expect(error.message).toContain(pluginId);
	expect(error.pluginId).toBe(pluginId);
}

/** A copy of a plugin with one part replaced, for shapes the fixtures do not cover. */
function withPart(plugin: QuestionPlugin, part: string, value: unknown): QuestionPlugin {
	return { ...plugin, [part]: value } as QuestionPlugin;
}

/** A web part with everything the contract asks for. */
const webPart = {
	label: "Short answer",
	noun: "short answer question",
	emptyDraft: () => ({ answers: [""] }),
	toDraft: (content: unknown) => content,
	toContent: (draft: unknown) => draft,
	loadStudentComponents: async () => ({ answer: {}, feedback: {} }),
	loadInstructorComponents: async () => ({ summary: {}, editor: {}, results: {} }),
};

describe("createQuestionRegistry: the shared part's shape", () => {
	it("refuses a schema that has no safeParse, naming the plugin and the schema", () => {
		const error = refusal([shortWithAnswerSchemaThatIsNotOne]);

		expectNamed(error, SHORT_TYPE);
		expect(error.message).toContain("answer");
	});

	it.each(["content", "contentInput", "studentContent", "results", "feedback"])(
		"refuses a missing %s schema",
		(schemaName) => {
			const schemas = { ...shortPlugin.shared.schemas, [schemaName]: undefined };

			expectNamed(refusal([withPart(shortPlugin, "shared", { ...shortPlugin.shared, schemas })]), SHORT_TYPE);
		},
	);

	it("refuses a shared part with no schemas at all", () => {
		expectNamed(refusal([withPart(shortPlugin, "shared", { ...shortPlugin.shared, schemas: undefined })]), SHORT_TYPE);
	});

	it("refuses a shared part with no feedbacker, naming the plugin and the function", () => {
		const error = refusal([shortWithoutFeedbacker]);

		expectNamed(error, SHORT_TYPE);
		expect(error.message).toContain("feedbackFor");
	});

	it("refuses a summariser that is not a function", () => {
		expectNamed(refusal([withPart(shortPlugin, "shared", { ...shortPlugin.shared, summarise: "tally" })]), SHORT_TYPE);
	});
});

describe("createQuestionRegistry: the server part's shape", () => {
	it("refuses a server part with no toStudentContent, naming the plugin and the function", () => {
		const error = refusal([shortWithoutStudentContent]);

		expectNamed(error, SHORT_TYPE);
		expect(error.message).toContain("toStudentContent");
	});

	it.each(["toStoredContent", "validateAnswer"])("refuses a server part with no %s", (hookName) => {
		const server = { ...shortPlugin.server, [hookName]: undefined };

		expectNamed(refusal([withPart(shortPlugin, "server", server)]), SHORT_TYPE);
	});

	it("refuses an acceptAnswer that is not a function, though it may be left out", () => {
		expectNamed(refusal([withPart(shortPlugin, "server", { ...shortPlugin.server, acceptAnswer: true })]), SHORT_TYPE);
	});

	it("refuses a server part that is not an object", () => {
		expectNamed(refusal([withPart(shortPlugin, "server", "server")]), SHORT_TYPE);
	});

	it("accepts a plugin with no server part, as the browser installs it", () => {
		const { server: _server, ...sharedOnly } = shortPlugin;

		expect(() => createQuestionRegistry([sharedOnly])).not.toThrow();
	});
});

describe("createQuestionRegistry: the checker part's shape", () => {
	it("refuses a checker part with no toCheckRequest, naming the plugin and the function", () => {
		const error = refusal([shortCheckedWithoutCheckRequest]);

		expectNamed(error, SHORT_CHECKED_TYPE);
		expect(error.message).toContain("toCheckRequest");
	});

	it.each(["createChecker", "referencesToCheck", "previewSettings"])("refuses a checker part with no %s", (hookName) => {
		const checked = { ...shortCheckedPlugin.checked, [hookName]: undefined };

		expectNamed(refusal([withPart(shortCheckedPlugin, "checked", checked)]), SHORT_CHECKED_TYPE);
	});

	it("refuses options that are not a schema", () => {
		const checked = { ...shortCheckedPlugin.checked, options: { URL: "http://checker-short:8080" } };

		expectNamed(refusal([withPart(shortCheckedPlugin, "checked", checked)]), SHORT_CHECKED_TYPE);
	});

	it("refuses a checker part that is not an object", () => {
		expectNamed(refusal([withPart(shortCheckedPlugin, "checked", null)]), SHORT_CHECKED_TYPE);
	});
});

describe("createQuestionRegistry: the web part's shape", () => {
	it("accepts a complete web part", () => {
		expect(() => createQuestionRegistry([withPart(shortPlugin, "web", webPart)])).not.toThrow();
	});

	it.each(["emptyDraft", "toDraft", "toContent", "loadStudentComponents", "loadInstructorComponents"])(
		"refuses a web part with no %s, naming the plugin and the function",
		(functionName) => {
			const error = refusal([withPart(shortPlugin, "web", { ...webPart, [functionName]: undefined })]);

			expectNamed(error, SHORT_TYPE);
			expect(error.message).toContain(functionName);
		},
	);

	it.each(["label", "noun"])("refuses a web part whose %s is not a non-empty string", (fieldName) => {
		expectNamed(refusal([withPart(shortPlugin, "web", { ...webPart, [fieldName]: "  " })]), SHORT_TYPE);
		expectNamed(refusal([withPart(shortPlugin, "web", { ...webPart, [fieldName]: undefined })]), SHORT_TYPE);
	});

	it("refuses an emptyAnswer that is not a function and an unavailableMessage that is not a string", () => {
		expectNamed(refusal([withPart(shortPlugin, "web", { ...webPart, emptyAnswer: {} })]), SHORT_TYPE);
		expectNamed(refusal([withPart(shortPlugin, "web", { ...webPart, unavailableMessage: 503 })]), SHORT_TYPE);
	});
});

describe("createQuestionRegistry: checker configuration names", () => {
	it("refuses a second plugin with the same envName, naming it and the plugin that has the name", () => {
		const error = refusal([shortCheckedPlugin, shortCheckedSharingEnvName]);

		expectNamed(error, shortCheckedSharingEnvName.manifest.id);
		expect(error.message).toContain(SHORT_CHECKED_TYPE);
		expect(error.message).toContain("SHORT");
	});

	it("refuses an envName inside another plugin's, in either order, naming the later plugin", () => {
		const insideAfter = refusal([shortCheckedPlugin, shortCheckedInsideEnvName]);
		expectNamed(insideAfter, shortCheckedInsideEnvName.manifest.id);
		expect(insideAfter.message).toContain(SHORT_CHECKED_TYPE);

		const insideBefore = refusal([shortCheckedInsideEnvName, shortCheckedPlugin]);
		expectNamed(insideBefore, SHORT_CHECKED_TYPE);
		expect(insideBefore.message).toContain(shortCheckedInsideEnvName.manifest.id);
	});

	it("accepts envNames that only share leading letters, not a whole word", () => {
		const shortish = { ...shortCheckedSharingEnvName, checked: { ...shortCheckedSharingEnvName.checked, envName: "SHORTER" } };

		expect(() => createQuestionRegistry([shortCheckedPlugin, shortish as QuestionPlugin])).not.toThrow();
	});

	it("refuses an envName that would read core's own CHECKER_TIMEOUT_MS, naming the plugin and the variable", () => {
		const error = refusal([shortCheckedWithReservedEnvName]);

		expectNamed(error, SHORT_CHECKED_TYPE);
		expect(error.message).toContain("CHECKER_TIMEOUT_MS");
	});

	it("reserves CHECKER_TIMEOUT_MS and the compose stack's own checker variables", () => {
		expect(RESERVED_CHECKER_VARIABLES).toEqual(
			expect.arrayContaining(["TIMEOUT_MS", "BACKEND", "QUEUE_TIMEOUT", "PREVIEW_REPLICAS", "PREVIEW_QUEUE_TIMEOUT"]),
		);
	});

	it.each(["TIMEOUT", "TIMEOUT_MS", "PREVIEW", "PREVIEW_REPLICAS", "QUEUE", "BACKEND", "FUNCTION", "TEST"])(
		"refuses the reserved envName %j",
		(envName) => {
			const checked = { ...shortCheckedPlugin.checked, envName };

			expectNamed(refusal([withPart(shortCheckedPlugin, "checked", checked)]), SHORT_CHECKED_TYPE);
		},
	);

	it.each(["MATHS_EXPRESSION", "STACK", "TIMEOUTS", "PREVIEWER"])("accepts the envName %j", (envName) => {
		const checked = { ...shortCheckedPlugin.checked, envName };

		expect(() => createQuestionRegistry([withPart(shortCheckedPlugin, "checked", checked)])).not.toThrow();
	});
});
