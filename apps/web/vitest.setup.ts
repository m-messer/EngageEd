// vitest.setup.ts
import { vi } from 'vitest'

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
