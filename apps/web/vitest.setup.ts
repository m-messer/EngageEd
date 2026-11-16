// vitest.setup.ts
import { vi } from 'vitest'

vi.mock("axios", () => ({
    default: {
        get: vi.fn(),
        post: vi.fn(),
        postForm: vi.fn(),
        interceptors: {
            response: {
                use: vi.fn(),
            },
        },
    },
}));
