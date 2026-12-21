// vitest.setup.ts
import { config } from "@vue/test-utils";
import { beforeAll, vi } from 'vitest'

vi.mock("axios", () => ({
    default: {
        get: vi.fn(),
        post: vi.fn(),
        patch: vi.fn(),
        put: vi.fn(),
        delete: vi.fn(),
        postForm: vi.fn(),
        interceptors: {
            response: {
                use: vi.fn(),
            },
        },
    },
}));

// Every mount gets the host kit the app provides (ADR-015), as every
// component in the app does, so a question type's components can inject it
// however a spec mounts them. Every installed type's student components are
// loaded first, as a student's page loads them on joining, and its instructor
// components too, so a spec that renders a type's component finds it at once. This runs after the spec file's own
// mocks are in place, so it imports the modules as the spec sees them. A
// spec in the Node environment mounts nothing and has no window for the
// router, so it is left alone.
beforeAll(async () => {
    if (typeof window === "undefined") {
        return;
    }
    const { HOST_KIT } = await import("@engageed/plugin-sdk/web");
    const appPlugins = await import("./src/plugins");
    const registry = await import("./src/question-types");
    Object.assign(config.global.provide, { [HOST_KIT]: appPlugins.hostKit });
    await registry.preloadQuestionTypes?.();
    await registry.preloadInstructorComponents?.();
});
