import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as sessionsApi from "../../../src/api/sessions";
import QuestionResults from "../../../src/components/QuestionResults.vue";
import SessionReviewResults from "../../../src/components/SessionReviewResults.vue";
import { bundledRegistry, heldEntry } from "../../bundledEntries";
import { settle, vuetify } from "../../questions";
import { mcqQuestion, uuid } from "../../questionFixtures";

// F18a review: the session's results and a past session's review show a
// bundled type that has not loaded as loading, and one whose part failed to
// load as could not be loaded, in a status region, as the list and the
// student's question do.

vi.mock("../../../src/api/sessions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/sessions")>();
	return { ...actual, getQuestionResults: vi.fn() };
});

const sessions = vi.mocked(sessionsApi);

const TYPE = "org.example.bundled-results";
const question = { ...mcqQuestion(1), type: TYPE, content: {} };
const results = { sessionId: uuid(900), questionId: question.id, version: 1, responseCount: 2, type: TYPE };

const statuses = () => [...document.querySelectorAll("[role=status]")].map((element) => element.textContent?.trim() ?? "");

const shells = {
	"the session's results": () => mount(QuestionResults, {
		props: { question, number: 1, open: true, results, loading: false, error: "" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	}),
	"a past session's review": () => mount(SessionReviewResults, {
		props: { sessionId: uuid(900), question },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	}),
};

let unregister: (() => void) | undefined;
let unmount: (() => void) | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	sessions.getQuestionResults.mockResolvedValue({ results, question } as never);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
	unmount?.();
	unmount = undefined;
	unregister?.();
	unregister = undefined;
	vi.restoreAllMocks();
});

for (const [name, mountShell] of Object.entries(shells)) {
	describe(name, () => {
		test("shows a bundled type as loading until its part fails to load, then says it could not be loaded", async () => {
			const held = heldEntry(TYPE, "Held");
			unregister = bundledRegistry().registerBundledQuestionType(held.entry);
			const wrapper = mountShell();
			unmount = () => wrapper.unmount();
			await settle();

			expect(statuses(), "while the part loads").toContain("Loading this question type…");

			const loading = bundledRegistry().loadQuestionTypes([TYPE]);
			held.fail();
			await loading;
			await settle();

			expect(statuses(), "once the part has failed").toContain("This question type could not be loaded. Reload the page to try again.");
			expect(statuses()).not.toContain("Loading this question type…");
		});
	});
}
