// @vitest-environment node
import { describe, expect, it } from "vitest";
import { firstLoadChunk, HOST_FOLDER, HOST_STYLESHEET } from "../../../build/hostModules";
import { HOST_STYLESHEET as LINKED_STYLESHEET } from "@/question-types/hostStyles";

/*
 * F15, slice host-modules (ADR-016): the host modules are entries of the
 * build, so Rollup would split what the page loads into a chunk for each
 * set of entries that shares it, some thirty scripts where there was one.
 * Everything the page imports statically stays in its entry chunk instead,
 * which the host modules' chunks import from: a phone fetches one script
 * for the app, as before, and the module it already ran.
 */

type Graph = Record<string, { imports?: string[]; dynamicImports?: string[]; isEntry?: boolean }>;

/** What Rollup's manualChunks is given, over a made-up module graph. */
function metaOf(graph: Graph) {
	return {
		getModuleIds: () => Object.keys(graph)[Symbol.iterator](),
		getModuleInfo: (id: string) =>
			graph[id] === undefined
				? null
				: {
						id,
						isEntry: graph[id].isEntry ?? false,
						importedIds: graph[id].imports ?? [],
						dynamicallyImportedIds: graph[id].dynamicImports ?? [],
					},
	};
}

const GRAPH: Graph = {
	"/web/index.html": { isEntry: true, imports: ["/web/src/main.ts"] },
	"/web/src/main.ts": { imports: ["/modules/vue/index.js", "/web/src/App.vue"], dynamicImports: ["/web/src/pages/join.vue"] },
	"/web/src/App.vue": { imports: ["/modules/vue/index.js", "/modules/vuetify/VApp.js", "/modules/vuetify/VApp.css"] },
	"/modules/vue/index.js": { isEntry: true },
	"/modules/vuetify/VApp.js": { isEntry: true, imports: ["/modules/vuetify/helpers.js"] },
	"/modules/vuetify/VApp.css": {},
	"/modules/vuetify/helpers.js": {},
	"/web/src/pages/join.vue": { imports: ["/modules/vuetify/VBtn.js"] },
	"/modules/vuetify/VBtn.js": { isEntry: true, imports: ["/modules/vuetify/helpers.js"] },
	"/modules/vuetify/VSlider.js": { isEntry: true, imports: ["/modules/vuetify/helpers.js", "/modules/vuetify/slider.js"] },
	"/modules/vuetify/slider.js": {},
};

describe("the page's first load", () => {
	it("keeps everything the page imports statically in its entry chunk, the host modules it uses included", () => {
		const chunkOf = firstLoadChunk("/web/index.html", "index");
		const meta = metaOf(GRAPH);
		for (const id of ["/web/index.html", "/web/src/main.ts", "/web/src/App.vue", "/modules/vue/index.js", "/modules/vuetify/VApp.js", "/modules/vuetify/VApp.css", "/modules/vuetify/helpers.js"]) {
			expect(chunkOf(id, meta), id).toBe("index");
		}
	});

	it("leaves what the page loads later, or only a plugin does, to Rollup", () => {
		const chunkOf = firstLoadChunk("/web/index.html", "index");
		const meta = metaOf(GRAPH);
		for (const id of ["/web/src/pages/join.vue", "/modules/vuetify/VBtn.js", "/modules/vuetify/VSlider.js", "/modules/vuetify/slider.js"]) {
			expect(chunkOf(id, meta), id).toBeUndefined();
		}
	});
});

describe("the host stylesheet", () => {
	it("is emitted where the app links it from", () => {
		expect(`/${HOST_FOLDER}/${HOST_STYLESHEET}`).toBe(LINKED_STYLESHEET);
	});
});
