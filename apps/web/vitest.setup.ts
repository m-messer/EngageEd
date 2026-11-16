// vitest.setup.ts
import { vi } from 'vitest'

vi.mock("axios", () => ({
    default: {
        post: vi.fn(),
        postForm: vi.fn()
    },
}));