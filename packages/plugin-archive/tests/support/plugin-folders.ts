import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repositoryRoot, temporaryFolder } from "./built.js";

/*
 * Small plugins written to folders of their own outside the repository, as
 * another publisher's would be. Each test changes only the files it is about.
 * They leave zod out, which the sample plugin bundles, to keep builds short.
 */

export const PLUGIN_ID = "org.example.tick";

const manifestSource = `
export const manifest = {
	id: "${PLUGIN_ID}",
	name: "Tick",
	version: "1.0.0",
	requires: "^1.0.0",
	publisher: "Example",
	licence: "AGPL-3.0-or-later",
	maturity: "alpha",
};
`;

const sharedSource = `
import { defineQuestionPlugin } from "@engageed/plugin-sdk";
import { manifest } from "./manifest.js";

const empty = { safeParse: (value) => ({ success: true, data: value }) };

export const sharedPlugin = defineQuestionPlugin({
	manifest,
	type: manifest.id,
	shared: {
		schemas: { content: empty, contentInput: empty, studentContent: empty, answer: empty, results: empty, feedback: empty },
		contentVersion: 1,
		summarise: () => ({}),
		feedbackFor: () => ({ verdict: "ungraded", feedback: {} }),
	},
});
`;

export const serverSource = `
import { defineServerPlugin } from "@engageed/plugin-sdk/server";
import { sharedPlugin } from "./shared.js";

export default defineServerPlugin({
	...sharedPlugin,
	server: { toStoredContent: () => ({}), toStudentContent: () => ({}), validateAnswer: () => undefined },
});
`;

export const webSource = `
import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { sharedPlugin } from "./shared.js";

export default defineWebPlugin({
	...sharedPlugin,
	web: {
		label: "Tick",
		noun: "tick question",
		emptyDraft: () => ({}),
		toDraft: () => ({}),
		toContent: () => ({}),
		loadStudentComponents: async () => (await import("./student.js")).components,
		loadInstructorComponents: async () => (await import("./instructor.js")).components,
	},
});
`;

const studentSource = `
import { h } from "vue";
const Tick = { render: () => h("p", "Tick") };
export const components = { answer: Tick, feedback: Tick };
`;

const instructorSource = `
import { h } from "vue";
const Tick = { render: () => h("p", "Tick, for the instructor") };
export const components = { summary: Tick, editor: Tick, results: Tick };
`;

/** A plugin that builds: no styles, no Vuetify, one chunk for each role. */
const baseFiles: Readonly<Record<string, string>> = {
	"package.json": JSON.stringify({ name: "tick", private: true, type: "module" }),
	"src/manifest.ts": manifestSource,
	"src/shared.ts": sharedSource,
	"src/server.ts": serverSource,
	"src/web.ts": webSource,
	"src/student.ts": studentSource,
	"src/instructor.ts": instructorSource,
};

/** The changes that give both roles a component with styles of its own, the student's scoped. */
export const styledFiles: Readonly<Record<string, string>> = {
	"src/student.ts": `
import Tick from "./StudentTick.vue";
export const components = { answer: Tick, feedback: Tick };
`,
	"src/instructor.ts": `
import Tick from "./InstructorTick.vue";
export const components = { summary: Tick, editor: Tick, results: Tick };
`,
	"src/StudentTick.vue": `
<script setup lang="ts">
const tick: string = "Tick";
</script>
<template><p class="student-tick">{{ tick }}</p></template>
<style scoped>.student-tick { letter-spacing: 3px; }</style>
`,
	"src/InstructorTick.vue": `
<template><p class="instructor-tick">Tick</p></template>
<style>.instructor-tick { letter-spacing: 5px; }</style>
`,
};

/** Writes a plugin's folder: the base files, with some replaced or added, or left out where given undefined. */
export function pluginFolder(changes: Readonly<Record<string, string | undefined>> = {}): string {
	const folder = temporaryFolder();
	for (const [name, contents] of Object.entries({ ...baseFiles, ...changes })) {
		if (contents !== undefined) {
			const path = join(folder, name);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, contents);
		}
	}
	symlinkSync(join(repositoryRoot, "node_modules"), join(folder, "node_modules"));
	return folder;
}
