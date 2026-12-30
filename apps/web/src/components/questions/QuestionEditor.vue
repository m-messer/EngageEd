<script setup lang="ts">
/**
 * The editor for adding or editing a question, shown on its own route
 * (`/collections/:id/questions/new?type=…` and `/collections/:id/questions/:questionId`).
 *
 * It owns what every type shares (the prompt, the explanation students read
 * once the answer is revealed, whether closing reveals it, saving, errors,
 * unsaved changes, focus) and renders the type's own editor from the registry for
 * the rest, once the type's components have loaded (ADR-015). It names no
 * question type.
 *
 * - Validation: the prompt and the type's fields carry rules from the shared
 *   schemas; on submit the input is then parsed with the shared envelope and
 *   its content with the type's plugin's input schema, the ones the API uses,
 *   so the form and the API agree. With errors, focus moves to the first
 *   invalid field and nothing is sent.
 * - Server errors (400, 404, 409, 503, network) are shown above the buttons,
 *   with focus moved to the message, and the typed content stays as it was.
 *   A 503 shows the type's own `unavailableMessage` when it has one (a type
 *   checked on save says its checker is unavailable).
 * - Unsaved changes: leaving the route with changes asks first (an in-app
 *   dialog), and closing or reloading the tab asks through the browser.
 * - The prompt and the explanation each show a live preview below their
 *   field, as students will see them.
 * - A type the registry does not have yet waits for a read of the installed
 *   list under way (ADR-016) before the editor says it is unknown.
 * - A question saved by a newer version of its type's plugin (ADR-016) is
 *   shown read-only with the contract's sentence: its content never reaches
 *   the type, as a draft or in the type's editor, and it cannot be saved.
 * - After saving it returns to the collection, which announces the result and
 *   focuses the question (see `stores/questionFlash.ts`).
 */
import {createQuestion, getQuestion, updateQuestion} from "@/api/questions";
import {getCollection} from "@/api/collections";
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import InstructorLayout from "@/components/InstructorLayout.vue";
import RichTextPreview from "@/components/RichTextPreview.vue";
import {installedPluginsRead, loadQuestionTypes, offeredQuestionTypes, QUESTION_TYPE_FAILED_NOTE, questionType, questionTypeFailed, useInstructorComponents} from "@/question-types";
import type {WebQuestionPlugin} from "@engageed/plugin-sdk/web";
import router from "@/router";
import {DEFAULT_RETURN_TO as INSTRUCTOR_HOME_PATH} from "@engageed/shared";
import {setPageTitle} from "@/router/navigation";
import {collectionPath} from "@/router/questionPaths";
import {setQuestionFlash} from "@/stores/questionFlash";
import {normalisedLength, questionExplanationRule, questionPromptRule} from "@/validators/QuestionValidator";
import {type Collection, type QuestionEnvelope, QUESTION_EXPLANATION_MAX_LENGTH, QUESTION_NEEDS_NEWER_PLUGIN, QUESTION_PROMPT_MAX_LENGTH, questionInputEnvelopeSchema} from "@engageed/shared";
import {computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch} from "vue";
import {onBeforeRouteLeave, onBeforeRouteUpdate} from "vue-router";

const props = defineProps<{
  collectionId: string
  /** The question to edit; absent to add one. */
  questionId?: string
  /** The type of a new question (the `type` query). Ignored when editing. */
  type?: string
}>();

const PROMPT_ID = "question-prompt";
const EXPLANATION_ID = "question-explanation";
const FORM_ID = "question-editor-form";

const collection = ref<Collection | null>(null);
const stored = ref<QuestionEnvelope | null>(null);
const entry = shallowRef<WebQuestionPlugin | null>(null);
const {componentsOf, failedToLoad} = useInstructorComponents(() => (entry.value ? [entry.value.type] : []));
/** The type's editor, once its components have loaded. */
const editorComponent = computed(() => (entry.value ? componentsOf(entry.value.type)?.editor : undefined));
const editorFailed = computed(() => entry.value !== null && failedToLoad(entry.value.type));

const loading = ref(true);
const loadError = ref("");
/** The server's 404 message ("Collection not found." or "Question not found."). */
const notFound = ref("");
/** Which of the two was not found, to offer the right way back. */
const missingCollection = ref(false);
const unknownType = ref(false);
/** The type is a bundled one whose part failed to load, so it is not unknown. */
const failedType = ref(false);

const prompt = ref("");
const explanation = ref("");
const revealOnClose = ref(false);
/** The type's draft, whose shape only the type knows. */
const draft = ref<unknown>(null);
/** The shell's fields and the content as loaded, to tell whether anything changed. */
let snapshot = "";

const saving = ref(false);
/** Set once saved, so leaving afterwards does not ask about unsaved changes. */
const saved = ref(false);
const serverError = ref("");
const formError = ref("");

const isEditing = computed(() => props.questionId !== undefined);
const locked = computed(() => stored.value?.inUse === true);
/** Saved by a newer version of its type's plugin than the one here, which cannot read its content. */
const needsNewer = computed(() => stored.value?.needsNewerPlugin === true);
const ready = computed(() => !loading.value && !loadError.value && !notFound.value && !unknownType.value && entry.value !== null);
const canEdit = computed(() => ready.value && !locked.value);

function serialise(): string {
  if (!entry.value) {
    return "";
  }
  return JSON.stringify({
    prompt: prompt.value,
    explanation: explanation.value,
    revealOnClose: revealOnClose.value,
    content: entry.value.web.toContent(draft.value),
  });
}

const dirty = computed(() => canEdit.value && !saved.value && serialise() !== snapshot);

let latestLoad = 0;

/** The type a new question gets: the `type` query, or the only registered type when there is just one. */
function typeForNew(): WebQuestionPlugin | undefined {
  const type = typeToLoadForNew();
  return type === undefined ? undefined : questionType(type);
}

/** The type a new question is of before it has loaded: the `type` query, or the only offered type. */
function typeToLoadForNew(): string | undefined {
  if (props.type !== undefined) {
    return props.type;
  }
  const offered = offeredQuestionTypes();
  return offered.length === 1 ? offered[0].type : undefined;
}

async function load() {
  const thisLoad = ++latestLoad;
  const { collectionId, questionId } = props;
  loading.value = true;
  loadError.value = "";
  notFound.value = "";
  missingCollection.value = false;
  unknownType.value = false;
  failedType.value = false;
  collection.value = null;
  stored.value = null;
  entry.value = null;
  serverError.value = "";
  formError.value = "";
  saved.value = false;
  try {
    const [collectionResult, questionResult] = await Promise.allSettled([
      getCollection(collectionId),
      questionId === undefined ? Promise.resolve(null) : getQuestion(collectionId, questionId),
    ]);
    if (thisLoad !== latestLoad) {
      return;
    }
    if (collectionResult.status === "rejected") {
      throw Object.assign(new Error("collection"), { cause: collectionResult.reason, collection: true });
    }
    if (questionResult.status === "rejected") {
      throw Object.assign(new Error("question"), { cause: questionResult.reason, collection: false });
    }
    // A type installed since this page loaded may still be on its way (ADR-016).
    await installedPluginsRead();
    const question = questionResult.value;
    // A bundled type's part loads when its editor opens.
    const wanted = question ? question.type : typeToLoadForNew();
    if (wanted !== undefined) {
      await loadQuestionTypes([wanted]);
    }
    if (thisLoad !== latestLoad) {
      return;
    }
    collection.value = collectionResult.value;
    const definition = question ? questionType(question.type) : typeForNew();
    if (!definition) {
      unknownType.value = true;
      failedType.value = wanted !== undefined && questionTypeFailed(wanted);
      setPageTitle(failedType.value ? "Question type not loaded" : "Unknown question type");
      return;
    }
    if (question?.needsNewerPlugin) {
      stored.value = question;
      setPageTitle(`Edit question ${question.position + 1}`);
      return;
    }
    entry.value = definition;
    stored.value = question;
    prompt.value = question ? question.prompt : "";
    // A type the shared contract does not know yet may come without them.
    explanation.value = question?.explanation ?? "";
    revealOnClose.value = question?.revealOnClose ?? false;
    draft.value = question ? definition.web.toDraft(question.content) : definition.web.emptyDraft();
    snapshot = serialise();
    setPageTitle(question ? `Edit question ${question.position + 1}` : `New ${definition.web.noun}`);
  } catch (wrapped) {
    if (thisLoad !== latestLoad) {
      return;
    }
    const { cause, collection: isCollection } = wrapped as { cause: unknown, collection: boolean };
    if (errorStatus(cause) === 404) {
      missingCollection.value = isCollection;
      notFound.value = toErrorMessage(cause);
      setPageTitle(isCollection ? "Collection not found" : "Question not found");
    } else {
      loadError.value = toErrorMessage(cause);
    }
  } finally {
    if (thisLoad === latestLoad) {
      loading.value = false;
    }
  }
}

watch(() => [props.collectionId, props.questionId, props.type], load, { immediate: true });

const heading = computed(() => {
  if (loading.value) {
    return "Loading the question…";
  }
  if (notFound.value) {
    return notFound.value;
  }
  if (unknownType.value) {
    return failedType.value ? "Question type not loaded" : "Unknown question type";
  }
  if (stored.value) {
    return `Edit question ${stored.value.position + 1}`;
  }
  if (entry.value) {
    return `New ${entry.value.web.noun}`;
  }
  return isEditing.value ? "Edit question" : "New question";
});

const backPath = computed(() => (missingCollection.value ? INSTRUCTOR_HOME_PATH : collectionPath(props.collectionId)));
const backLabel = computed(() => {
  if (missingCollection.value) {
    return "Back to your collections";
  }
  return collection.value ? `Back to ${collection.value.title}` : "Back to the collection";
});

// Saving

/** Focuses the first field showing an error, in page order. */
function focusFirstInvalid(): boolean {
  const field = document
    .getElementById(FORM_ID)
    ?.querySelector<HTMLElement>(".v-input--error textarea:not(.v-textarea__sizer), .v-input--error input:not([type=hidden])");
  field?.focus();
  return field !== null && field !== undefined;
}

type FormRef = { validate: () => Promise<{ valid: boolean }> };
const form = ref<FormRef | null>(null);

async function save() {
  const definition = entry.value;
  if (saving.value || !definition || !canEdit.value || !editorComponent.value) {
    return;
  }
  serverError.value = "";
  formError.value = "";
  const result = await form.value?.validate();
  if (!result?.valid) {
    await nextTick();
    focusFirstInvalid();
    return;
  }
  const input = questionInputEnvelopeSchema.safeParse({
    type: definition.type,
    prompt: prompt.value,
    explanation: explanation.value,
    revealOnClose: revealOnClose.value,
  });
  const content = definition.shared.schemas.contentInput.safeParse(definition.web.toContent(draft.value));
  if (!input.success || !content.success) {
    // Every field passed its own rule, so this is about the question as a whole.
    const issues = !input.success ? input.error.issues : content.error?.issues;
    formError.value = issues?.[0]?.message ?? "This question is not valid.";
    await nextTick();
    document.getElementById("question-form-error")?.focus();
    return;
  }
  const body = { ...input.data, content: content.data };
  const { collectionId, questionId } = props;
  saving.value = true;
  try {
    const question = questionId === undefined
      ? await createQuestion(collectionId, body)
      : await updateQuestion(collectionId, questionId, body);
    saved.value = true;
    setQuestionFlash({
      collectionId,
      message: questionId === undefined ? `Question ${question.position + 1} added.` : `Question ${question.position + 1} saved.`,
      focus: { kind: "question", questionId: question.id },
    });
    await router.push(collectionPath(collectionId));
  } catch (error) {
    serverError.value = errorStatus(error) === 503 && definition.web.unavailableMessage
      ? definition.web.unavailableMessage
      : toErrorMessage(error);
  } finally {
    saving.value = false;
  }
  if (serverError.value) {
    await nextTick();
    document.getElementById("question-server-error")?.focus();
  }
}

function cancel() {
  void router.push(backPath.value);
}

// Unsaved changes

const confirmOpen = ref(false);
let answerLeave: ((leave: boolean) => void) | null = null;
let focusBeforeConfirm: HTMLElement | null = null;

function askToLeave(): Promise<boolean> {
  focusBeforeConfirm = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  confirmOpen.value = true;
  return new Promise((resolve) => {
    answerLeave = resolve;
  });
}

function answer(leave: boolean) {
  const resolve = answerLeave;
  answerLeave = null;
  confirmOpen.value = false;
  resolve?.(leave);
}

watch(confirmOpen, async (isOpen) => {
  if (isOpen) {
    await nextTick();
    await nextTick();
    document.getElementById("question-discard-cancel")?.focus();
    return;
  }
  if (answerLeave) {
    // Closed with Escape or a click outside: stay.
    answer(false);
  }
  const element = focusBeforeConfirm;
  focusBeforeConfirm = null;
  await nextTick();
  await nextTick();
  // Back to where the instructor was (focus may still be on the closing dialog's button).
  if (element?.isConnected) {
    element.focus();
  }
});

onBeforeRouteLeave(async (to) => {
  if (dirty.value && !(await askToLeave())) {
    return false;
  }
  if (!saved.value && to.path === collectionPath(props.collectionId)) {
    // Back on the list, focus returns to where the instructor came from.
    setQuestionFlash({
      collectionId: props.collectionId,
      focus: props.questionId === undefined ? { kind: "add" } : { kind: "edit", questionId: props.questionId },
    });
  }
  return true;
});

onBeforeRouteUpdate(async () => {
  if (dirty.value && !(await askToLeave())) {
    return false;
  }
  return true;
});

function onBeforeUnload(event: BeforeUnloadEvent) {
  if (dirty.value) {
    event.preventDefault();
    event.returnValue = "";
  }
}

onMounted(() => window.addEventListener("beforeunload", onBeforeUnload));

onBeforeUnmount(() => {
  latestLoad++;
  window.removeEventListener("beforeunload", onBeforeUnload);
  answer(false);
});

const promptRules = [questionPromptRule];
const explanationRules = [questionExplanationRule];
</script>

<template>
  <InstructorLayout>
    <router-link id="editor-back" :to="backPath" class="text-inherit text-break d-inline-flex align-center mb-4 text-body-1">
      <v-icon icon="mdi-arrow-left" size="small" class="me-1" aria-hidden="true"></v-icon>{{ backLabel }}
    </router-link>

    <h1 id="question-editor-title" tabindex="-1" class="text-h4 text-break mb-4">{{ heading }}</h1>

    <div v-if="loading" id="question-editor-loading" role="status">
      <p class="d-sr-only">Loading the question…</p>
      <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
    </div>

    <div v-else-if="notFound" id="question-editor-not-found">
      <p class="text-body-1">
        It may have been deleted, or the link may be wrong.
        <router-link :to="backPath">{{ missingCollection ? "Go to your collections" : "Go back to the collection" }}</router-link>.
      </p>
    </div>

    <div v-else-if="loadError" id="question-editor-load-error">
      <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
      <v-btn id="question-editor-retry" variant="outlined" @click="load">Try again</v-btn>
    </div>

    <div v-else-if="unknownType" id="question-editor-unknown-type">
      <p class="text-body-1">{{ failedType ? QUESTION_TYPE_FAILED_NOTE : "This app cannot edit this type of question." }}</p>
    </div>

    <div v-else-if="needsNewer" id="question-editor-needs-newer-plugin">
      <v-alert type="info" class="mb-4">{{ QUESTION_NEEDS_NEWER_PLUGIN }}</v-alert>
      <v-btn variant="outlined" :to="backPath">{{ backLabel }}</v-btn>
    </div>

    <div v-else-if="locked" id="question-editor-locked">
      <v-alert type="info" class="mb-4">
        This question is on screen in a live session, so it cannot be changed until you open another question, close and clear it in the session, or end the session.
      </v-alert>
      <v-btn variant="outlined" :to="backPath">{{ backLabel }}</v-btn>
    </div>

    <v-form
      v-else-if="canEdit && entry"
      :id="FORM_ID"
      ref="form"
      :readonly="saving"
      validate-on="input lazy"
      @submit.prevent="save"
    >
      <v-textarea
        :id="PROMPT_ID"
        v-model="prompt"
        label="Question"
        :rules="promptRules"
        :counter="QUESTION_PROMPT_MAX_LENGTH"
        :counter-value="normalisedLength"
        rows="3"
        auto-grow
        required
      ></v-textarea>
      <RichTextPreview :source="prompt" label="Preview of the question"></RichTextPreview>

      <component :is="editorComponent" v-if="editorComponent" v-model="draft" class="mt-4" id-prefix="question" :readonly="saving"></component>
      <p v-else-if="editorFailed" role="alert" class="text-body-1 mt-4">The editor for this question type could not be loaded. Reload the page to try again.</p>
      <div v-else id="question-type-editor-loading" class="mt-4" role="status">
        <p class="d-sr-only">Loading the editor…</p>
        <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
      </div>

      <v-textarea
        :id="EXPLANATION_ID"
        v-model="explanation"
        class="mt-4"
        label="Explanation (optional)"
        hint="Students read it once you reveal the answer."
        persistent-hint
        :rules="explanationRules"
        :counter="QUESTION_EXPLANATION_MAX_LENGTH"
        :counter-value="normalisedLength"
        rows="2"
        auto-grow
      ></v-textarea>
      <RichTextPreview :source="explanation" label="Preview of the explanation"></RichTextPreview>

      <v-checkbox
        id="question-reveal-on-close"
        v-model="revealOnClose"
        class="mt-2"
        label="Reveal the answer when this question closes"
        hide-details
      ></v-checkbox>

      <v-alert v-if="formError" id="question-form-error" type="error" tabindex="-1" class="mt-4">{{ formError }}</v-alert>
      <v-alert v-if="serverError" id="question-server-error" type="error" tabindex="-1" class="mt-4">{{ serverError }}</v-alert>

      <div class="d-flex flex-wrap justify-end ga-2 mt-6">
        <v-btn id="question-cancel" variant="text" :disabled="saving" @click="cancel">Cancel</v-btn>
        <v-btn id="question-save" type="submit" color="primary" variant="flat" :loading="saving">
          {{ isEditing ? "Save changes" : "Add question" }}
        </v-btn>
      </div>
    </v-form>

    <v-dialog v-model="confirmOpen" max-width="480" aria-labelledby="question-discard-heading">
      <v-card>
        <v-card-title id="question-discard-heading" tag="h2" class="text-h6 text-wrap text-break">Discard your changes?</v-card-title>
        <v-card-text>You have changed this question and not saved it. If you leave now, your changes will be lost.</v-card-text>
        <v-card-actions class="flex-wrap justify-end">
          <v-btn id="question-discard-cancel" @click="answer(false)">Keep editing</v-btn>
          <v-btn id="question-discard-confirm" color="error" variant="flat" @click="answer(true)">Discard changes</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </InstructorLayout>
</template>
