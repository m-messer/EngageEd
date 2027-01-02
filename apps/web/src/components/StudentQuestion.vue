<script setup lang="ts">
/**
 * The question a student answers on their phone. It fetches the question on
 * screen (and any answer already sent) whenever `openQuestionId` names one and
 * it, its phase or its reveal changes, so a reopened question shows any edit
 * made while it was closed and a revealed one brings this student's
 * feedback (ADR-011). It says who the student is in as, shows a "Question"
 * heading with the rendered prompt and the type's answer component below it,
 * and sends with one button. The prompt is not the heading itself because it
 * may hold paragraphs, lists and code (ADR-005). Once a question has loaded,
 * the polite status region says a new question is open, and its prompt takes
 * focus when `focusPrompt` is set or focus has nowhere to be (the view it was
 * in has gone); focus on a control still on the page stays put.
 *
 * A closed question stays on screen with the student's own answer read-only
 * and no Send answer button, and the status region says it is closed. Once
 * its answer is revealed, the verdict shows in words beside an icon, then the
 * type's feedback component and the explanation, until it is hidden again.
 * When `openQuestionId` goes back to null the question also stays, closed, with
 * Send answer disabled. Errors, the API's or the contract's, are shown in an
 * alert. It never names a type: the type's components come from the registry
 * once they have loaded, which the join page starts as soon as the student
 * joins (ADR-015). A question of a type this app does not have says so in the
 * status region instead, once any read of the installed list under way has
 * finished: until then it says the question is loading (ADR-016).
 *
 * A revealed answer whose check is not stored yet has the verdict "checking"
 * (ADR-013). Correctness never comes on a socket, so while the verdict is
 * "checking" it asks for the question again every 2 seconds, for up to about
 * 30 seconds, and stops once a verdict lands; a close, reveal, hide or reopen
 * starts a fresh load, which ends the polling.
 *
 * While `qaSlot` says the question on screen is a Q&A slot (F18), which
 * takes questions, not answers, it shows the slot's prompt and nothing to
 * answer with, whatever the type and whether or not this app has it: the
 * join page puts the Q&A panel straight after it. The session's state
 * decides that, never the type.
 */
import {errorMessage} from "@/api/client";
import {LazyRichText} from "@/components/LazyRichText";
import {currentQuestion, submitResponse} from "@/api/participants";
import {questionType, questionTypeFailed, questionTypeLoading, useStudentComponents} from "@/question-types";
import {
  type CurrentQuestionResponse,
  type FeedbackVerdict,
  QUESTION_CLOSED,
  type QuestionPhase,
  submitResponseEnvelopeSchema,
} from "@engageed/shared";
import {computed, nextTick, onBeforeUnmount, ref, watch} from "vue";

const props = withDefaults(defineProps<{
  /**
   * The question on the session's screens, open or closed (see `phase`), or
   * null once it has been cleared. Named from before a closed question stayed
   * on screen.
   */
  openQuestionId: string | null
  /** Its phase, from the session's state: open unless given. */
  phase?: QuestionPhase | null
  /** The closed question's answer is revealed to students. */
  answerRevealed?: boolean
  /** The session's collection, shown above the question for context. */
  title: string
  /** The participant's display name: who the student is in as. */
  name: string
  /**
   * The student has just arrived by joining: focus the first question's prompt
   * once it loads. Read once, so a later question never takes focus from them.
   */
  focusPrompt?: boolean
  /** The question on screen is a Q&A slot, from the session's `qa.slot`: show its prompt and take no answer. */
  qaSlot?: boolean
}>(), { phase: "open", answerRevealed: false, qaSlot: false });

const SENT = "Answer sent. You can change it until the question closes.";
const CLOSED = `${QUESTION_CLOSED} Please wait for the next one.`;
const REVEALED = `${QUESTION_CLOSED} The answer is revealed below.`;
const NEW_QUESTION = "A new question is open.";
const CANNOT_SHOW = "This question can’t be shown here.";
const NOT_LOADED = "This question could not be shown. Reload the page to try again.";
/** How often to ask again while the answer is being checked, and for how long at most. */
const CHECKING_POLL_MS = 2_000;
const CHECKING_POLL_LIMIT_MS = 30_000;

/** Each verdict in words, with an icon beside it so it is never told by colour alone. Ungraded has none. */
const VERDICTS: Record<Exclude<FeedbackVerdict, "ungraded">, { words: string, icon: string }> = {
  correct: { words: "Correct", icon: "mdi-check-circle" },
  partlyCorrect: { words: "Partly correct", icon: "mdi-circle-half-full" },
  incorrect: { words: "Incorrect", icon: "mdi-close-circle" },
  unanswered: { words: "You didn’t answer", icon: "mdi-minus-circle-outline" },
  checking: { words: "Checking your answer", icon: "mdi-timer-sand" },
};

const loaded = ref<CurrentQuestionResponse | null>(null);
const loading = ref(false);
const loadFailed = ref(false);
/** The answer being chosen, in the question type's own shape; the type's component edits it. */
const draft = ref<unknown>(null);
const sending = ref(false);
/** The answer component says Send answer must wait: a preview of the answer is pending or says it is unreadable (ADR-014). */
const blocked = ref(false);
const sent = ref(false);
/** A question has just loaded and the student has not acted on it yet. */
const fresh = ref(false);
const error = ref("");
/**
 * The question held was fetched for the phase and reveal on screen now. Any
 * change clears it until its refetch answers, so feedback held from an earlier
 * reveal never shows for a later one, even when that refetch fails.
 */
const fetchedForCurrentState = ref(false);
/** The prompt's own element, rendered at once so focus never waits for RichText to load. */
const promptElement = ref<HTMLElement | null>(null);
// Deliberately not reactive: only the question the student arrived at is focused.
let focusPending = props.focusPrompt === true;

const question = computed(() => loaded.value?.question ?? null);
const definition = computed(() => (question.value ? questionType(question.value.type) : undefined));
/** A question of a type this app does not have (ADR-015). */
const unavailable = computed(() => !props.qaSlot && question.value !== null && definition.value === undefined && !questionTypeLoading(question.value.type));
/** The question is shown: a slot needs only its prompt, anything else its type too. */
const shown = computed(() => question.value !== null && (props.qaSlot || definition.value !== undefined));
const {componentsOf, failedToLoad} = useStudentComponents(() => (question.value && !props.qaSlot ? [question.value.type] : []));
/** The type's components, once they have loaded. */
const components = computed(() => (question.value ? componentsOf(question.value.type) : undefined));
const componentsFailed = computed(() => question.value !== null && failedToLoad(question.value.type));
const idPrefix = computed(() => `student-question-${question.value?.id}`);
/** The question on screen is closed, by the session's state or by the API's answer: it takes no answers. */
const closedOnScreen = computed(() => props.openQuestionId !== null && (props.phase === "closed" || loaded.value?.phase === "closed"));
const closed = computed(() => props.openQuestionId === null
  || props.phase !== "open"
  || (loaded.value !== null && (question.value === null || loaded.value.phase !== "open")));
/**
 * This student's feedback, shown only while the session says the answer is
 * revealed, so a hide takes it away at once, and only from the fetch made for
 * that reveal.
 */
const feedback = computed(() => (props.phase === "closed" && props.answerRevealed && fetchedForCurrentState.value ? loaded.value?.feedback ?? null : null));
const verdict = computed(() => (feedback.value && feedback.value.verdict !== "ungraded" ? VERDICTS[feedback.value.verdict] : null));

const statusText = computed(() => {
  if (unavailable.value) {
    // A bundled type whose part failed to load may load after a reload; one this app lacks never will.
    return question.value && questionTypeFailed(question.value.type) ? NOT_LOADED : CANNOT_SHOW;
  }
  if (loading.value && !closedOnScreen.value && props.openQuestionId !== null) {
    return "Loading the question…";
  }
  if (question.value && !definition.value && !props.qaSlot) {
    return "Loading the question…";
  }
  if (definition.value && !components.value && !componentsFailed.value && !props.qaSlot) {
    return "Loading the question…";
  }
  if (closed.value) {
    return feedback.value ? REVEALED : CLOSED;
  }
  if (sent.value) {
    return SENT;
  }
  return fresh.value ? NEW_QUESTION : "";
});

let latestLoad = 0;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
/** When the current run of "checking" replies began, or undefined when there is none. */
let checkingSince: number | undefined;

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = undefined;
  checkingSince = undefined;
}

/** Asks again in 2 seconds while the shown verdict is "checking", until about 30 seconds have passed. */
function pollWhileChecking(thisLoad: number) {
  if (feedback.value?.verdict !== "checking") {
    stopPolling();
    return;
  }
  checkingSince ??= Date.now();
  if (Date.now() + CHECKING_POLL_MS - checkingSince > CHECKING_POLL_LIMIT_MS) {
    return;
  }
  pollTimer = setTimeout(() => void refresh(thisLoad), CHECKING_POLL_MS);
}

/**
 * Fetches the question again for the same phase and reveal, keeping what is
 * shown until the reply lands. A failed poll is not an error worth showing:
 * the verdict stays "checking" and the polling stops.
 */
async function refresh(thisLoad: number) {
  pollTimer = undefined;
  try {
    const current = await currentQuestion();
    if (thisLoad !== latestLoad) {
      return;
    }
    loaded.value = current;
    pollWhileChecking(thisLoad);
  } catch {
    if (thisLoad === latestLoad) {
      stopPolling();
    }
  }
}

onBeforeUnmount(() => {
  latestLoad++;
  stopPolling();
});

/** Focus has fallen to the body, as it does when the element holding it is removed. */
function focusIsNowhere(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

/** The answer a student starts from, with the type the shell adds, or null for a type with none or not installed. */
function startingAnswer(type: string): unknown {
  const empty = questionType(type)?.web.emptyAnswer?.();
  return empty === undefined ? null : { ...empty, type };
}

async function load() {
  const thisLoad = ++latestLoad;
  stopPolling();
  if (question.value?.id !== props.openQuestionId) {
    // Another question: take the old one away. The same one closing, revealed or reopened stays while it refetches.
    loaded.value = null;
  }
  loading.value = true;
  loadFailed.value = false;
  fetchedForCurrentState.value = false;
  sent.value = false;
  fresh.value = false;
  error.value = "";
  try {
    const current = await currentQuestion();
    if (thisLoad !== latestLoad) {
      return;
    }
    loaded.value = current;
    fetchedForCurrentState.value = true;
    const loadedQuestion = current.question;
    draft.value = current.answer ?? (loadedQuestion ? startingAnswer(loadedQuestion.type) : null);
    fresh.value = loadedQuestion !== null && current.phase === "open";
    pollWhileChecking(thisLoad);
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

// A type installed since the question loaded (ADR-016): the answer starts from its empty answer, as it would have.
watch(definition, (current, previous) => {
  if (current && !previous && draft.value === null && !loaded.value?.answer && question.value) {
    draft.value = startingAnswer(question.value.type);
  }
});

// A new question's answer component starts afresh and says so itself if it is blocked.
watch(() => question.value?.id, () => {
  blocked.value = false;
});

watch(() => [props.openQuestionId, props.phase, props.answerRevealed], () => {
  if (props.openQuestionId === null) {
    stopPolling();
    error.value = "";
    fetchedForCurrentState.value = false;
  } else {
    // A new question, one reopened (it may have been edited while closed), or a close, reveal or hide.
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
  if (!answeredQuestion || closed.value || sending.value || props.qaSlot) {
    return;
  }
  fresh.value = false;
  const request = submitResponseEnvelopeSchema.safeParse({ questionId: answeredQuestion.id, answer: draft.value });
  if (!request.success) {
    error.value = request.error.issues[0]?.message ?? "";
    return;
  }
  // The envelope checks the answer's type; the type's plugin checks the rest, with its own messages.
  const ownAnswer: Record<string, unknown> = { ...request.data.answer };
  delete ownAnswer.type;
  const own = definition.value?.shared.schemas.answer.safeParse(ownAnswer);
  if (own && !own.success) {
    error.value = own.error.issues[0]?.message ?? "";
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
  <template v-if="question && shown">
    <h1 class="text-h5 mb-2">Question</h1>
    <div :id="`${idPrefix}-prompt`" ref="promptElement" class="student-question-prompt text-body-1 text-break mb-4" tabindex="-1">
      <LazyRichText :source="question.prompt"></LazyRichText>
    </div>
    <p v-if="componentsFailed && !qaSlot" role="alert" class="text-body-1">{{ NOT_LOADED }}</p>
    <form v-if="components && !qaSlot" novalidate @submit.prevent="send">
      <component
        :is="components.answer"
        :key="question.id"
        :model-value="draft"
        :question="question"
        :id-prefix="idPrefix"
        :disabled="closed"
        @update:model-value="choose"
        @update:blocked="blocked = $event"
      ></component>
      <v-btn
        v-if="!closedOnScreen"
        type="submit"
        color="primary"
        size="large"
        block
        class="mt-6"
        :disabled="closed || blocked"
        :aria-describedby="blocked ? `${idPrefix}-preview` : undefined"
        :loading="sending"
      >Send answer</v-btn>
    </form>
    <div v-if="feedback && components && !qaSlot" class="mt-6">
      <p v-if="verdict" class="d-flex align-center ga-2 text-h6 mb-4">
        <v-icon :icon="verdict.icon" aria-hidden="true"></v-icon>
        <span>{{ verdict.words }}</span>
      </p>
      <component
        :is="components.feedback"
        :question="question"
        :answer="loaded?.answer ?? null"
        :feedback="feedback"
        :id-prefix="idPrefix"
      ></component>
      <template v-if="feedback.explanation">
        <h2 class="text-subtitle-1 font-weight-bold mt-6 mb-2">Explanation</h2>
        <div class="text-body-1 text-break">
          <LazyRichText :source="feedback.explanation"></LazyRichText>
        </div>
      </template>
    </div>
  </template>
  <v-progress-linear v-if="loading && !question" indeterminate aria-hidden="true"></v-progress-linear>
  <div id="student-question-status" class="text-body-1 mt-4" role="status" aria-live="polite" aria-atomic="true">{{ statusText }}</div>
  <v-alert v-if="error" id="student-question-error" type="error" variant="tonal" class="mt-4">
    {{ error }}
    <template v-if="loadFailed" #append>
      <v-btn variant="outlined" @click="retry">Try again</v-btn>
    </template>
  </v-alert>
</template>
