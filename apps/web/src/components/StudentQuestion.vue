<script setup lang="ts">
/**
 * The question a student answers on their phone. It fetches the open question
 * (and any answer already sent) whenever `openQuestionId` names one, new or
 * reopened (it may have been edited while closed), says who the student is in
 * as, shows a "Question" heading with the rendered prompt and the type's
 * answer component below it, and sends with one button. The prompt is not
 * the heading itself because it may hold paragraphs, lists and code
 * (ADR-005). Once a question has loaded, the polite
 * status region says a new question is open, and its prompt takes focus when
 * `focusPrompt` is set or focus has nowhere to be (the view it was in has
 * gone); focus on a control still on the page stays put. When
 * `openQuestionId` goes back to null the question stays on screen, closed: its
 * controls are disabled and a polite status region says so, as it says when an
 * answer was sent. Errors, the API's or the contract's, are shown in an alert.
 * It never names a type.
 */
import {errorMessage} from "@/api/client";
import {currentQuestion, submitResponse} from "@/api/participants";
import {LazyRichText} from "@/components/LazyRichText";
import {questionType} from "@/question-types";
import {type CurrentQuestionResponse, QUESTION_CLOSED, submitResponseRequestSchema} from "@engageed/shared";
import {computed, nextTick, ref, watch} from "vue";

const props = defineProps<{
  /** The session's open question, or null once it has closed. */
  openQuestionId: string | null
  /** The session's collection, shown above the question for context. */
  title: string
  /** The participant's display name: who the student is in as. */
  name: string
  /**
   * The student has just arrived by joining: focus the first question's prompt
   * once it loads. Read once, so a later question never takes focus from them.
   */
  focusPrompt?: boolean
}>();

const SENT = "Answer sent. You can change it until the question closes.";
const CLOSED = `${QUESTION_CLOSED} Please wait for the next one.`;
const NEW_QUESTION = "A new question is open.";

const loaded = ref<CurrentQuestionResponse | null>(null);
const loading = ref(false);
const loadFailed = ref(false);
/** The answer being chosen, in the question type's own shape; the type's component edits it. */
const draft = ref<unknown>(null);
const sending = ref(false);
const sent = ref(false);
/** A question has just loaded and the student has not acted on it yet. */
const fresh = ref(false);
const error = ref("");
/** The prompt's own element, rendered at once so focus never waits for RichText to load. */
const promptElement = ref<HTMLElement | null>(null);
// Deliberately not reactive: only the question the student arrived at is focused.
let focusPending = props.focusPrompt === true;

const question = computed(() => loaded.value?.question ?? null);
const definition = computed(() => (question.value ? questionType(question.value.type) : undefined));
const idPrefix = computed(() => `student-question-${question.value?.id}`);
const closed = computed(() => props.openQuestionId === null || (loaded.value !== null && question.value === null));

const statusText = computed(() => {
  if (loading.value) {
    return "Loading the question…";
  }
  if (closed.value) {
    return CLOSED;
  }
  if (sent.value) {
    return SENT;
  }
  return fresh.value ? NEW_QUESTION : "";
});

let latestLoad = 0;

/** Focus has fallen to the body, as it does when the element holding it is removed. */
function focusIsNowhere(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

async function load() {
  const thisLoad = ++latestLoad;
  loaded.value = null;
  loading.value = true;
  loadFailed.value = false;
  sent.value = false;
  fresh.value = false;
  error.value = "";
  try {
    const current = await currentQuestion();
    if (thisLoad !== latestLoad) {
      return;
    }
    loaded.value = current;
    const loadedQuestion = current.question;
    draft.value = current.answer ?? (loadedQuestion ? questionType(loadedQuestion.type)?.emptyAnswer(loadedQuestion) : null);
    fresh.value = loadedQuestion !== null;
    const takeFocus = focusPending;
    focusPending = false;
    await nextTick();
    if (thisLoad === latestLoad && (takeFocus || focusIsNowhere())) {
      promptElement.value?.focus();
    }
  } catch (failure) {
    if (thisLoad !== latestLoad) {
      return;
    }
    loadFailed.value = true;
    error.value = errorMessage(failure);
  } finally {
    if (thisLoad === latestLoad) {
      loading.value = false;
    }
  }
}

watch(() => props.openQuestionId, (id) => {
  if (id === null) {
    error.value = "";
  } else {
    // A new question, or one reopened: it may have been edited while it was closed.
    void load();
  }
}, { immediate: true });

function retry() {
  if (props.openQuestionId !== null) {
    void load();
  }
}

/** The student changed their choice: an earlier confirmation or error no longer applies. */
function choose(value: unknown) {
  draft.value = value;
  sent.value = false;
  fresh.value = false;
  error.value = "";
}

async function send() {
  const answeredQuestion = question.value;
  if (!answeredQuestion || closed.value || sending.value) {
    return;
  }
  fresh.value = false;
  const request = submitResponseRequestSchema.safeParse({ questionId: answeredQuestion.id, answer: draft.value });
  if (!request.success) {
    error.value = request.error.issues[0]?.message ?? "";
    return;
  }
  sending.value = true;
  sent.value = false;
  error.value = "";
  try {
    await submitResponse(request.data);
    if (question.value?.id === answeredQuestion.id) {
      sent.value = true;
    }
  } catch (failure) {
    if (question.value?.id === answeredQuestion.id) {
      error.value = errorMessage(failure);
    }
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <p class="text-body-2 text-break mb-1">You’re in as {{ name }}</p>
  <p class="text-body-2 text-medium-emphasis text-break mb-2">{{ title }}</p>
  <template v-if="question && definition">
    <h1 class="text-h5 mb-2">Question</h1>
    <div :id="`${idPrefix}-prompt`" ref="promptElement" class="student-question-prompt text-body-1 text-break mb-4" tabindex="-1">
      <LazyRichText :source="question.prompt"></LazyRichText>
    </div>
    <form novalidate @submit.prevent="send">
      <component
        :is="definition.answer"
        :key="question.id"
        :model-value="draft"
        :question="question"
        :id-prefix="idPrefix"
        :disabled="closed"
        @update:model-value="choose"
      ></component>
      <v-btn
        type="submit"
        color="primary"
        size="large"
        block
        class="mt-6"
        :disabled="closed"
        :loading="sending"
      >Send answer</v-btn>
    </form>
  </template>
  <v-progress-linear v-if="loading" indeterminate aria-hidden="true"></v-progress-linear>
  <div id="student-question-status" class="text-body-1 mt-4" role="status" aria-live="polite" aria-atomic="true">{{ statusText }}</div>
  <v-alert v-if="error" id="student-question-error" type="error" variant="tonal" class="mt-4">
    {{ error }}
    <template v-if="loadFailed" #append>
      <v-btn variant="outlined" @click="retry">Try again</v-btn>
    </template>
  </v-alert>
</template>
