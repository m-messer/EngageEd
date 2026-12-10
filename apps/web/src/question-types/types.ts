/**
 * question-types/types.ts
 *
 * What the web app needs to know about one question type. The question list,
 * the editor shell and the student's question view only ever talk to a type
 * through this interface, so a new type is a folder next to `mcq/` plus one
 * line in `./index.ts`.
 */

import { type Component, defineAsyncComponent, h } from "vue";

/** The part of a zod schema the shell needs, so the web app does not depend on zod directly. */
export interface InputParser {
	safeParse(value: unknown):
		| { success: true, data: unknown }
		| { success: false, error: { issues: ReadonlyArray<{ message: string, path: ReadonlyArray<PropertyKey> }> } }
}

/** The fields every stored question has, whatever its type (see `questionBaseShape`). */
export interface StoredQuestionLike {
	id: string
	type: string
	prompt: string
	position: number
	hasResponses: boolean
	content: unknown
}

/**
 * One question type.
 *
 * - `StoredQuestion` is the stored question as the API returns it (e.g. `McqQuestion`).
 * - `Draft` is the type's editor draft: the type-specific part of the form
 *   (everything except the prompt, which the shell owns). It must be plain
 *   data, so the shell can compare it to detect unsaved changes.
 * - `StudentQuestion` is the question as a student sees it (e.g. `McqStudentQuestion`).
 * - `Answer` is the type's answer (e.g. `McqAnswer`), possibly not yet complete
 *   while the student is choosing: the shell checks it against the shared
 *   `submitResponseRequestSchema` before sending, and shows that message.
 */
export interface QuestionTypeDefinition<StoredQuestion extends StoredQuestionLike, Draft, StudentQuestion = unknown, Answer = unknown> {
	/** The `type` discriminator in the shared schemas. */
	type: StoredQuestion["type"]
	/** A short name to show beside a question and in the "add" menu: "Multiple choice". */
	label: string
	/** The name in running text, after "New …": "multiple-choice question". */
	noun: string
	/**
	 * Shows a stored question's content in the list, below its number and
	 * prompt. Props: `question: StoredQuestion`, `idPrefix: string` (unique per question).
	 */
	summary: Component
	/**
	 * Edits a draft. Props: `modelValue: Draft` (v-model; the component may change
	 * it in place), `idPrefix: string`, `readonly: boolean`. Its fields take
	 * part in the shell's `v-form`, so give each a `:rules` from the shared
	 * schemas and an `id`; the shell focuses the first invalid one on submit.
	 */
	editor: Component
	/** The draft for a new question of this type. */
	emptyDraft(): Draft
	/** The draft for editing a stored question. */
	toDraft(question: StoredQuestion): Draft
	/**
	 * The `content` to send for a draft, before parsing. The shell sends
	 * `inputSchema.parse({ type, prompt, content })`.
	 */
	toContent(draft: Draft): unknown
	/** The type's shared input schema (e.g. `mcqQuestionInputSchema`), the same one the API validates with. */
	inputSchema: InputParser
	/**
	 * Shown instead of the server's message when saving answers 503. A type
	 * whose content the API checks through a checker on save (ADR-013) says
	 * here that the checker is unavailable and to try again; without it the
	 * server's own message shows.
	 */
	unavailableMessage?: string
	/**
	 * Lets a student answer an open question. Props: `question: StudentQuestion`,
	 * `modelValue: Answer` (v-model; emit a new value, do not change it in place),
	 * `idPrefix: string`, `disabled: boolean`. The shell shows the prompt in
	 * the element with id `${idPrefix}-prompt`: name the group of controls by
	 * it. Import it eagerly, not lazily: it must show the moment a question
	 * opens, without fetching more code over a busy lecture hall's wifi.
	 * A type whose answer is checked before it is sent (ADR-014) may emit
	 * `update:blocked` (boolean): true while Send answer must wait. The shell
	 * ties the status element with id `${idPrefix}-preview` to the button.
	 */
	answer: Component
	/** The answer a student starts from, with nothing chosen or entered. */
	emptyAnswer(question: StudentQuestion): Answer
	/**
	 * Shows a student what the type tells of the right answer once a closed
	 * question's answer is revealed (ADR-011), below their own answer, which
	 * the shell shows read-only. Props: `question: StudentQuestion`, `answer:
	 * Answer | null` (what the student sent, if anything), `feedback` (the
	 * type's member of the shared `QuestionFeedback`, e.g. `McqFeedback`),
	 * `idPrefix: string`. The shell shows the verdict and the explanation.
	 * Mark everything in words, not by colour alone. Import it eagerly: it
	 * shows the moment the answer is revealed.
	 */
	feedback: Component
	/**
	 * Shows a question's results to its instructor, below the shell's heading
	 * and response count. Props: `question: StoredQuestion`, `results` (the type's member
	 * of the shared `QuestionResults`, e.g. `McqResults`), `idPrefix: string`.
	 * Give every figure as text, not by a bar or colour alone. Import it
	 * eagerly: it shows the moment a question opens on the session page.
	 */
	results: Component
}

/**
 * A definition with its types erased, as the registry stores it. The shell
 * only passes a definition's own drafts back to it, so this is safe.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyQuestionTypeDefinition = QuestionTypeDefinition<any, any, any, any>;

/** Declares a type with its own types checked, for registering in `./index.ts`. */
export function defineQuestionType<StoredQuestion extends StoredQuestionLike, Draft, StudentQuestion = unknown, Answer = unknown>(
	definition: QuestionTypeDefinition<StoredQuestion, Draft, StudentQuestion, Answer>,
): AnyQuestionTypeDefinition {
	return definition;
}

/** Shown in place of a type's editor whose code failed to load (e.g. the network dropped). */
const EditorLoadError = {
	name: "QuestionEditorLoadError",
	render: () => h("p", { role: "alert", class: "text-body-1" }, "The editor for this question type could not be loaded. Reload the page to try again."),
};

/**
 * A type's editor component, loaded only when an editor opens so the
 * collection page does not carry every type's editor. Use for `editor`.
 */
export function lazyEditor(loader: () => Promise<Component | { default: Component }>): Component {
	return defineAsyncComponent({ loader, errorComponent: EditorLoadError });
}
