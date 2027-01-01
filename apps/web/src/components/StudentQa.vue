<script setup lang="ts">
/**
 * The student's Q&A panel (F18): a field to ask the instructor a question
 * while the session's Q&A is `open`, and this student's own questions, each
 * with a button to withdraw it. It reads the questions when it mounts, open
 * or not, so a reload keeps them, and again when Q&A opens after a read that
 * failed. With Q&A closed it shows the questions, if there are any, with the
 * contract's sentence that questions are closed, and nothing at all when
 * there are none, unless a slot's prompt leads it, as it does for a slot
 * closed before F18b that is still on screen. Once the session has ended it says so instead, and offers
 * no Withdraw, which the API would always refuse.
 *
 * A question is checked with the shared schema before it is sent, and a
 * refusal keeps what was typed and shows the server's sentence at the field.
 * A withdrawal the API answers 404 to is already gone, so the question goes
 * from the list too; any other failure keeps it and says why in an alert.
 * What was sent or withdrawn is said in a polite live region that stays on
 * the page, so it is read out even when the panel goes with it, and so is
 * Q&A closing or opening while the session is live. When the field, or the
 * whole panel, goes from under the student's focus, focus moves to the
 * panel's heading, or to the page's heading once the panel has gone. The text
 * is plain text everywhere, never `RichText`.
 *
 * While a Q&A slot is on screen (F18b) the page gives the slot's `prompt`,
 * its Markdown, which leads the panel as its intro, rendered the way the
 * instructor wrote it. The prompt's element takes focus when a prompt arrives
 * while focus has nowhere to be or is on the page's heading, as a question's
 * prompt does, and never from a field or button the student is on. When the
 * prompt goes from under the student's focus, focus moves the way it does when
 * the field goes. The field and the list are the same ones, so what was typed
 * survives the prompt coming and going.
 */
import {errorMessage, errorStatus} from "@/api/client";
import {askQaQuestion, listOwnQaQuestions, withdrawQaQuestion} from "@/api/participants";
import {LazyRichText} from "@/components/LazyRichText";
import {focusPageHeading} from "@/router/navigation";
import {qaQuestionRule} from "@/validators/QaValidator";
import {askQaQuestionRequestSchema, type OwnQaQuestion, QA_CLOSED, QA_QUESTION_MAX_LENGTH} from "@engageed/shared";
import {computed, nextTick, onBeforeUnmount, ref, watch} from "vue";

const props = defineProps<{
  /** The session's Q&A is open: the student may ask. */
  open: boolean
  /** The session has ended: nothing can be asked or withdrawn. */
  ended: boolean
  /** How many questions a student may ask a minute, from the session's state. */
  perMinute: number
  /** The prompt of the Q&A slot on screen, in Markdown, which leads the panel. */
  prompt?: string
}>();

const SENT = "Your question was sent.";
const WITHDRAWN = "Your question was withdrawn.";
const CLOSED = "Questions are closed.";
const OPENED = "You can ask questions now.";
const ENDED = "This session has ended.";
const FORM_ID = "student-qa-form";

const questions = ref<OwnQaQuestion[]>([]);
const listLoading = ref(false);
const listError = ref("");
const text = ref("");
/** The server's refusal of the question typed, shown at the field. */
const askError = ref("");
const asking = ref(false);
/** The ids of the questions whose withdrawal is on its way. */
const withdrawing = ref<string[]>([]);
const withdrawError = ref("");
const announcement = ref("");
const form = ref<{ validate: () => Promise<{ valid: boolean }>, resetValidation: () => void } | null>(null);
const panelHeading = ref<HTMLElement | null>(null);
const listHeading = ref<HTMLElement | null>(null);
const promptElement = ref<HTMLElement | null>(null);

const visible = computed(() => props.open || questions.value.length > 0 || Boolean(props.prompt));
const limitHint = computed(() => `You can ask ${props.perMinute} ${props.perMinute === 1 ? "question" : "questions"} a minute.`);

let latestLoad = 0;
/** What this page asked and withdrew while the list was being read, which a read begun earlier may not hold. */
let askedDuringLoad: OwnQaQuestion[] = [];
let withdrawnDuringLoad = new Set<string>();

async function loadList() {
  const thisLoad = ++latestLoad;
  askedDuringLoad = [];
  withdrawnDuringLoad = new Set();
  listLoading.value = true;
  listError.value = "";
  try {
    const { questions: read } = await listOwnQaQuestions();
    if (thisLoad !== latestLoad) {
      return;
    }
    const readIds = new Set(read.map((question) => question.id));
    questions.value = [
      ...read.filter((question) => !withdrawnDuringLoad.has(question.id)),
      ...askedDuringLoad.filter((question) => !readIds.has(question.id) && !withdrawnDuringLoad.has(question.id)),
    ];
  } catch (failure) {
    if (thisLoad === latestLoad) {
      listError.value = errorMessage(failure);
    }
  } finally {
    if (thisLoad === latestLoad) {
      listLoading.value = false;
    }
  }
}

void loadList();

/**
 * Puts focus on the panel's heading, or on the page's once the panel has gone,
 * when what held it has just left the page.
 */
async function focusAfterRemoval() {
  await nextTick();
  if (panelHeading.value) {
    panelHeading.value.focus();
  } else {
    focusPageHeading();
  }
}

// This runs before the page updates, so it can still see whether focus is in the form about to go.
watch(() => props.open, (open) => {
  // A read that failed while Q&A was closed showed nothing: try again once the student can ask.
  if (open && listError.value !== "" && !listLoading.value) {
    void loadList();
  }
  if (!open && document.getElementById(FORM_ID)?.contains(document.activeElement)) {
    void focusAfterRemoval();
  }
  // The end of the session is said by the page.
  if (!props.ended) {
    void announce(open ? OPENED : CLOSED);
  }
});

/** Focus has fallen to the body, as it does when the element holding it is removed. */
function focusIsNowhere(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

/** Focus is on the page's heading, where the page put it on arrival and nothing the student chose. */
function focusIsOnPageHeading(): boolean {
  const heading = document.querySelector("h1");
  return heading !== null && document.activeElement === heading;
}

// A prompt that arrives takes focus from nowhere or from the page's heading, never from a field the student is in.
watch(() => props.prompt, async (prompt) => {
  if (!prompt) {
    // This runs before the page updates, so it can still see whether focus is on the prompt about to go.
    if (promptElement.value?.contains(document.activeElement)) {
      void focusAfterRemoval();
    }
    return;
  }
  await nextTick();
  if (props.prompt === prompt && (focusIsNowhere() || focusIsOnPageHeading())) {
    promptElement.value?.focus();
  }
});

onBeforeUnmount(() => {
  latestLoad++;
});

// What the server refused was the text typed before.
watch(text, () => {
  askError.value = "";
});

/** Says the message in the polite region, emptied first so the same message twice is read out twice. */
async function announce(message: string) {
  announcement.value = "";
  await nextTick();
  announcement.value = message;
}

async function ask() {
  if (asking.value || !form.value) {
    return;
  }
  asking.value = true;
  try {
    if (!(await form.value.validate()).valid) {
      return;
    }
    const request = askQaQuestionRequestSchema.safeParse({ text: text.value });
    if (!request.success) {
      askError.value = request.error.issues[0]?.message ?? "";
      return;
    }
    const { question } = await askQaQuestion(request.data.text);
    questions.value = [...questions.value, question];
    if (listLoading.value) {
      askedDuringLoad.push(question);
    }
    text.value = "";
    form.value?.resetValidation();
    void announce(SENT);
  } catch (failure) {
    askError.value = errorMessage(failure);
  } finally {
    asking.value = false;
  }
}

/** Takes a question off the list and puts focus where its button was, as the button goes with it. */
async function remove(id: string) {
  questions.value = questions.value.filter((question) => question.id !== id);
  if (listLoading.value) {
    withdrawnDuringLoad.add(id);
  }
  await nextTick();
  if (listHeading.value) {
    listHeading.value.focus();
  } else {
    await focusAfterRemoval();
  }
}

async function withdraw(question: OwnQaQuestion) {
  if (withdrawing.value.includes(question.id)) {
    return;
  }
  withdrawing.value = [...withdrawing.value, question.id];
  withdrawError.value = "";
  try {
    await withdrawQaQuestion(question.id);
    await remove(question.id);
    void announce(WITHDRAWN);
  } catch (failure) {
    if (errorStatus(failure) === 404) {
      // It is already gone: not one of this student's any more.
      await remove(question.id);
      void announce(WITHDRAWN);
    } else {
      withdrawError.value = errorMessage(failure);
    }
  } finally {
    withdrawing.value = withdrawing.value.filter((id) => id !== question.id);
  }
}
</script>

<template>
  <div>
    <section v-if="visible" class="mt-8" aria-labelledby="student-qa-heading">
      <h2 id="student-qa-heading" ref="panelHeading" class="text-h6 mb-2" tabindex="-1">Ask a question</h2>
      <div v-if="prompt" id="student-qa-prompt" ref="promptElement" class="text-body-1 text-break mb-4" tabindex="-1">
        <LazyRichText :source="prompt"></LazyRichText>
      </div>
      <v-form v-if="open" :id="FORM_ID" ref="form" validate-on="invalid-input" @submit.prevent="ask">
        <v-text-field
          id="student-qa-field"
          v-model="text"
          label="Your question"
          :counter="QA_QUESTION_MAX_LENGTH"
          persistent-counter
          :hint="limitHint"
          persistent-hint
          :rules="[qaQuestionRule]"
          :error-messages="askError"
          autocomplete="off"
          class="mb-2"
        ></v-text-field>
        <v-btn
          type="submit"
          color="primary"
          size="large"
          min-height="48"
          block
          :disabled="asking"
          :loading="asking"
        >Ask</v-btn>
      </v-form>
      <p v-else-if="ended" id="student-qa-ended" class="text-body-1">{{ ENDED }}</p>
      <p v-else id="student-qa-closed" class="text-body-1">{{ QA_CLOSED }}</p>
      <p v-if="listLoading" class="text-body-2 mt-4">Loading your questions…</p>
      <v-alert v-if="listError && !listLoading" id="student-qa-list-error" type="error" variant="tonal" class="mt-4">
        {{ listError }}
        <template #append>
          <v-btn variant="outlined" @click="loadList">Try again</v-btn>
        </template>
      </v-alert>
      <template v-if="questions.length > 0">
        <h3 ref="listHeading" class="text-subtitle-1 font-weight-bold mt-6 mb-2" tabindex="-1">Your questions</h3>
        <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
        <ol class="list-unstyled" role="list">
          <li v-for="question in questions" :key="question.id" class="d-flex align-center ga-2 py-2">
            <span class="flex-grow-1 text-body-1 text-break">{{ question.text }}</span>
            <v-btn
              v-if="!ended"
              variant="outlined"
              min-height="48"
              :aria-label="`Withdraw: ${question.text}`"
              :disabled="withdrawing.includes(question.id)"
              :loading="withdrawing.includes(question.id)"
              @click="withdraw(question)"
            >Withdraw</v-btn>
          </li>
        </ol>
      </template>
      <v-alert v-if="withdrawError" id="student-qa-withdraw-error" type="error" variant="tonal" class="mt-4">{{ withdrawError }}</v-alert>
    </section>
    <div id="student-qa-status" class="d-sr-only" role="status" aria-live="polite" aria-atomic="true">{{ announcement }}</div>
  </div>
</template>
