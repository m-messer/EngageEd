import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { vi } from "vitest";
import { httpError, instructor } from "./utils";

// Boots the whole app (App.vue, the real router with its guard and navigation
// effects, the real store and pages) on fresh modules, with only axios mocked.

export type Mocked = ReturnType<typeof vi.fn>;
export type MockedAxios = {
	get: Mocked
	post: Mocked
	patch: Mocked
	put: Mocked
	delete: Mocked
	interceptors: { response: { use: Mocked } }
};

export interface FakeServer {
	signedIn: boolean
	collections: unknown[]
	/** Every collection's questions (the fake does not tell collections apart). */
	questions?: unknown[]
}

/** jsdom has no visualViewport; Vuetify's overlays (the dialogs) need one. */
export function stubVisualViewport() {
	Object.defineProperty(window, "visualViewport", {
		value: {
			width: 360,
			height: 740,
			scale: 1,
			offsetLeft: 0,
			offsetTop: 0,
			pageTop: 0,
			pageLeft: 0,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		},
		writable: true,
		configurable: true,
	});
}

/** Answers GETs for /me, the list and each collection from `server`. */
export function serveGets(axios: MockedAxios, server: FakeServer) {
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			if (!server.signedIn) {
				throw httpError(401, { error: "You are not signed in." }, url);
			}
			return { status: 200, data: { user: instructor } };
		}
		if (url === "/api/collections") {
			return { status: 200, data: { collections: server.collections, hasMore: false } };
		}
		const questions = /^\/api\/collections\/([^/]+)\/questions$/.exec(url);
		if (questions) {
			const owner = server.collections.find((c) => (c as { id: string }).id === decodeURIComponent(questions[1]));
			if (!owner) {
				throw httpError(404, { error: "Collection not found." }, url);
			}
			return { status: 200, data: { questions: server.questions ?? [] } };
		}
		const match = /^\/api\/collections\/(.+)$/.exec(url);
		const found = match && server.collections.find((c) => (c as { id: string }).id === decodeURIComponent(match[1]));
		if (found) {
			return { status: 200, data: { collection: found } };
		}
		throw httpError(404, { error: "Collection not found." }, url);
	});
}

export async function settle() {
	for (let i = 0; i < 6; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

export async function bootApp(path: string, server: FakeServer) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as MockedAxios;
	serveGets(axios, server);
	const { createVuetify } = await import("vuetify");
	const components = await import("vuetify/components");
	const directives = await import("vuetify/directives");
	const router = (await import("../src/router")).default;
	const store = await import("../src/stores/auth");
	const App = (await import("../src/App.vue")).default;
	// The fresh modules have a registry and a host kit of their own: provide
	// that kit, and load the types' components, as vitest.setup.ts does for
	// the modules it saw.
	const { HOST_KIT } = await import("@engageed/plugin-sdk/web");
	const { hostKit } = await import("../src/plugins");
	const registry = await import("../src/question-types");
	await registry.preloadQuestionTypes?.();
	await registry.preloadInstructorComponents?.();

	await router.push(path);
	const wrapper: VueWrapper = mount(App, {
		global: { plugins: [createVuetify({ components, directives }), router], provide: { [HOST_KIT]: hostKit } },
		attachTo: document.body,
	});
	await router.isReady();
	await settle();
	return { axios, router, store, wrapper };
}
