<script setup lang="ts">
/**
 * What a lecture projector shows of a live session (ADR-017), however the
 * page got it. Between questions: where to join, the join code and a large
 * QR code. With a question on screen: its number and prompt, its answer
 * count and whether answers are closed, and, as students see it, the type's
 * answer component, disabled, until results are shown or the answer is
 * revealed. Then the type's results, marking nothing correct before reveal
 * and showing at most `PRESENTER_GROUP_LIMIT` groups, or, for a type that
 * does not declare `resultsHideCorrect`, a sentence until reveal; revealed
 * with results hidden, the type's summary; and once revealed, the
 * explanation. A small join code and QR code sit in a corner, which Q hides.
 *
 * It never names a type: each comes from the registry, and a bundled type
 * still loading shows as loading, never as not installed (F18a). The type's
 * own parts are parsed by its schemas here, so content a schema refuses says
 * it cannot be shown. It shows the light theme unless the viewer chose dark,
 * which this browser keeps; F, T and Q, and the buttons, switch full screen,
 * theme and the corner QR code.
 */
import {parseQuestion, parseResults, parseStudentQuestion, safely} from "@/api/envelopes";
import RichText from "@/components/RichText.vue";
import {
  loadQuestionTypes,
  QUESTION_TYPE_FAILED_NOTE,
  questionType,
  questionTypeFailed,
  questionTypeLoading,
  type RegisteredQuestionType,
  useInstructorComponents,
  useStudentComponents,
} from "@/question-types";
import {joinPath, type PresenterScreen, type PresenterUnavailableReason, QUESTION_NEEDS_NEWER_PLUGIN, type QuestionEnvelope, type QuestionResultsEnvelope, type StudentQuestionEnvelope} from "@engageed/shared";
import {computed, onBeforeUnmount, onMounted, ref, watch} from "vue";

const props = defineProps<{
  screen: PresenterScreen
  /** The connection is down and the page is trying again. */
  reconnecting: boolean
}>();

/** At most this many groups of typed answers show, so a stray answer is not put in front of the room. */
const PRESENTER_GROUP_LIMIT = 5;

const THEME_STORAGE_KEY = "engageed:presenter-theme";
const LOADING_NOTE = "Loading this question type…";
const NOT_INSTALLED_NOTE = "This question’s type is not installed, so only its prompt is shown.";
const UNREADABLE_NOTE = "This question’s content cannot be shown.";
const UNAVAILABLE_NOTES: Record<PresenterUnavailableReason, string> = {
  notInstalled: NOT_INSTALLED_NOTE,
  needsNewerPlugin: QUESTION_NEEDS_NEWER_PLUGIN,
  unreadable: UNREADABLE_NOTE,
};

type Shown =
  | { kind: "note", prompt: string, note: string }
  | { kind: "student", question: StudentQuestionEnvelope, plugin: RegisteredQuestionType }
  | { kind: "full", question: QuestionEnvelope, results: QuestionResultsEnvelope | null, plugin: RegisteredQuestionType };

const question = computed(() => props.screen.question);
const view = computed(() => question.value?.view ?? null);
/** The type of the question on screen, when the screen names one. */
const viewType = computed(() => (view.value && view.value.kind !== "unavailable" ? view.value.question.type : null));

watch(viewType, (type) => {
  if (type) {
    void loadQuestionTypes([type]);
  }
}, {immediate: true});

/** The question on screen as this app can show it, its type's parts parsed by the type's schemas. */
const shown = computed<Shown | null>(() => {
  const current = question.value;
  if (!current) {
    return null;
  }
  const currentView = current.view;
  if (currentView.kind === "unavailable") {
    return {kind: "note", prompt: currentView.prompt, note: UNAVAILABLE_NOTES[currentView.reason]};
  }
  const prompt = currentView.question.prompt;
  const type = currentView.question.type;
  const plugin = questionType(type);
  if (!plugin) {
    if (questionTypeLoading(type)) {
      return {kind: "note", prompt, note: LOADING_NOTE};
    }
    return {kind: "note", prompt, note: questionTypeFailed(type) ? QUESTION_TYPE_FAILED_NOTE : NOT_INSTALLED_NOTE};
  }
  if (currentView.kind === "student") {
    const parsed = safely(parseStudentQuestion, currentView.question);
    return parsed.success ? {kind: "student", question: parsed.data, plugin} : {kind: "note", prompt, note: UNREADABLE_NOTE};
  }
  if (currentView.question.needsNewerPlugin) {
    return {kind: "note", prompt, note: QUESTION_NEEDS_NEWER_PLUGIN};
  }
  const parsedQuestion = safely(parseQuestion, currentView.question);
  const parsedResults = current.results ? safely(parseResults, current.results) : null;
  if (!parsedQuestion.success || (parsedResults && !parsedResults.success)) {
    return {kind: "note", prompt, note: UNREADABLE_NOTE};
  }
  return {kind: "full", question: parsedQuestion.data, results: parsedResults?.data ?? null, plugin};
});

const student = useStudentComponents(() => (view.value?.kind === "student" && viewType.value ? [viewType.value] : []));
const instructor = useInstructorComponents(() => (view.value?.kind === "full" && viewType.value ? [viewType.value] : []));

/** What shows below the prompt: the type's answer, results or summary, the fallback sentence, or nothing. */
const content = computed(() => {
  const current = question.value;
  const parsed = shown.value;
  if (!current || !parsed || parsed.kind === "note") {
    return null;
  }
  const type = parsed.question.type;
  if (parsed.kind === "student") {
    return {kind: "answer" as const, parsed, component: student.componentsOf(type)?.answer, failed: student.failedToLoad(type)};
  }
  const failed = instructor.failedToLoad(type);
  if (current.resultsShown && parsed.results) {
    if (!current.answerRevealed && !parsed.plugin.web.resultsHideCorrect) {
      return {kind: "fallback" as const};
    }
    return {kind: "results" as const, parsed, results: parsed.results, component: instructor.componentsOf(type)?.results, failed};
  }
  if (current.answerRevealed) {
    return {kind: "summary" as const, parsed, component: instructor.componentsOf(type)?.summary, failed};
  }
  return null;
});

/** The answer a student starts from, as the student's question gives it, which the disabled answer shows. */
const emptyAnswer = computed(() => {
  const parsed = shown.value;
  if (parsed?.kind !== "student") {
    return null;
  }
  const empty = parsed.plugin.web.emptyAnswer?.();
  return empty === undefined ? null : {...empty, type: parsed.question.type};
});

const explanation = computed(() => (question.value?.answerRevealed && shown.value?.kind === "full" ? shown.value.question.explanation : ""));
const answersText = computed(() => {
  const count = question.value?.responseCount ?? 0;
  return `${count} ${count === 1 ? "answer" : "answers"}`;
});
const announcement = computed(() => (question.value ? `Question ${question.value.number}` : ""));

const joinUrl = computed(() => (props.screen.status === "live" ? `${window.location.origin}${joinPath(props.screen.joinCode)}` : ""));
const joinAddress = `${window.location.host}/join`;
/** The join link's QR code as an SVG data URL; its light modules and quiet zone are white, so it reads in both themes. */
const qrSrc = ref("");

watch(joinUrl, async (url) => {
  qrSrc.value = "";
  if (!url) {
    return;
  }
  try {
    const {default: QRCode} = await import("qrcode");
    const svg = await QRCode.toString(url, {type: "svg", margin: 4});
    if (joinUrl.value === url) {
      qrSrc.value = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    }
  } catch {
    // No QR code: the address and the join code still show.
  }
}, {immediate: true});

const cornerShown = ref(true);

function readTheme(): "light" | "dark" {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

const theme = ref(readTheme());

function toggleTheme() {
  theme.value = theme.value === "light" ? "dark" : "light";
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme.value);
  } catch {
    // Not kept: the projector opens light next time.
  }
}

const fullScreen = ref(false);

function syncFullScreen() {
  fullScreen.value = Boolean(document.fullscreenElement);
}

function toggleFullScreen() {
  if (document.fullscreenElement) {
    void document.exitFullscreen?.()?.catch(() => undefined);
  } else {
    void document.documentElement.requestFullscreen?.()?.catch(() => undefined);
  }
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
}

function onKeydown(event: KeyboardEvent) {
  if (event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented || isTyping(event.target)) {
    return;
  }
  const key = event.key.toLowerCase();
  if (key === "f") {
    toggleFullScreen();
  } else if (key === "t") {
    toggleTheme();
  } else if (key === "q" && question.value) {
    cornerShown.value = !cornerShown.value;
  } else {
    return;
  }
  event.preventDefault();
}

onMounted(() => {
  document.addEventListener("keydown", onKeydown);
  document.addEventListener("fullscreenchange", syncFullScreen);
  syncFullScreen();
});

onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown);
  document.removeEventListener("fullscreenchange", syncFullScreen);
});
</script>

<template>
  <v-theme-provider :theme="theme" with-background class="presenter-screen d-flex flex-column pa-6">
    <div class="d-flex align-center ga-2 mb-4">
      <p class="text-subtitle-1 text-medium-emphasis text-break flex-grow-1">{{ screen.collectionTitle }}</p>
      <p v-if="reconnecting" class="text-subtitle-1 d-flex align-center ga-1">
        <v-icon icon="mdi-wifi-off" size="small" aria-hidden="true"></v-icon>Reconnecting…
      </p>
      <div class="presenter-controls d-flex ga-1">
        <v-btn :icon="fullScreen ? 'mdi-fullscreen-exit' : 'mdi-fullscreen'" variant="text" :aria-label="fullScreen ? 'Leave full screen' : 'Full screen'" aria-keyshortcuts="F" @click="toggleFullScreen"></v-btn>
        <v-btn icon="mdi-theme-light-dark" variant="text" :aria-label="theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'" aria-keyshortcuts="T" @click="toggleTheme"></v-btn>
        <v-btn v-if="question" icon="mdi-qrcode" variant="text" :aria-label="cornerShown ? 'Hide QR code' : 'Show QR code'" aria-keyshortcuts="Q" @click="cornerShown = !cornerShown"></v-btn>
      </div>
    </div>

    <p class="d-sr-only" aria-live="polite">{{ announcement }}</p>

    <div v-if="screen.status === 'ended'" class="flex-grow-1 d-flex align-center justify-center">
      <h1 class="text-h3 text-center">This session has ended</h1>
    </div>

    <div v-else-if="!question" class="flex-grow-1 d-flex flex-column align-center justify-center text-center ga-4">
      <h1 class="text-h3 text-break">Join at {{ joinAddress }}</h1>
      <p class="presenter-join-code font-weight-bold">{{ screen.joinCode }}</p>
      <img v-if="qrSrc" :src="qrSrc" alt="QR code of the join link" class="presenter-qr-large">
    </div>

    <div v-else class="d-flex ga-6 flex-grow-1">
      <div class="flex-grow-1 text-break">
        <h1 class="text-h4 mb-2">Question {{ question.number }}</h1>
        <RichText :source="shown?.kind === 'note' ? shown.prompt : (shown?.question.prompt ?? '')" class="text-h5 mb-4"></RichText>

        <p v-if="shown?.kind === 'note'" class="text-body-1 mb-4">{{ shown.note }}</p>
        <template v-else-if="content">
          <p v-if="content.kind === 'fallback'" class="text-body-1 mb-4">Results show here once the answer is revealed.</p>
          <p v-else-if="content.failed" class="text-body-1 mb-4">{{ QUESTION_TYPE_FAILED_NOTE }}</p>
          <p v-else-if="!content.component" class="text-body-1 mb-4">{{ LOADING_NOTE }}</p>
          <component :is="content.component" v-else-if="content.kind === 'answer'" :question="content.parsed.question" :model-value="emptyAnswer" id-prefix="presenter-answer" :disabled="true"></component>
          <component :is="content.component" v-else-if="content.kind === 'results'" :question="content.parsed.question" :results="content.results" id-prefix="presenter-results" :show-correct="question.answerRevealed" :group-limit="PRESENTER_GROUP_LIMIT"></component>
          <component :is="content.component" v-else :question="content.parsed.question" id-prefix="presenter-summary"></component>
        </template>

        <p class="text-h6 d-flex flex-wrap align-center ga-4 mt-4">
          <span>{{ answersText }}</span><span v-if="question.phase === 'closed'" class="d-flex align-center ga-1"><span class="d-sr-only">.</span><v-icon icon="mdi-lock-outline" aria-hidden="true"></v-icon>Answers closed</span>
        </p>

        <template v-if="explanation">
          <h2 class="text-h6 mt-6 mb-2">Explanation</h2>
          <RichText :source="explanation" class="text-body-1"></RichText>
        </template>
      </div>

      <div v-if="cornerShown && screen.status === 'live'" class="presenter-corner text-center flex-shrink-0">
        <img v-if="qrSrc" :src="qrSrc" alt="QR code of the join link" class="presenter-qr-small">
        <p class="text-body-1">{{ joinAddress }}</p>
        <p class="text-h6 font-weight-bold">{{ screen.joinCode }}</p>
      </div>
    </div>
  </v-theme-provider>
</template>

<style scoped>
/*
 * Sized from the viewport, which Vuetify's utilities do not cover: the root
 * font size follows the projector's smaller side, so Vuetify's type (in rem),
 * the type's own components, KaTeX and Shiki all scale with it. It applies
 * only while this screen is on the page.
 */
:global(html:has(.presenter-screen)) {
  font-size: clamp(1rem, 3.2vmin, 3rem);
}

.presenter-screen {
  min-height: 100dvh;
}

.presenter-join-code {
  font-size: 5em;
  letter-spacing: 0.1em;
  line-height: 1.1;
}

.presenter-qr-large {
  width: min(50vmin, 32em);
  height: auto;
}

.presenter-qr-small {
  width: 8em;
  height: auto;
}

/* Out of the way until the pointer or focus comes to them; focus-within keeps them visible from the keyboard. */
.presenter-controls {
  opacity: 0.25;
  transition: opacity 0.2s;
}

.presenter-controls:hover,
.presenter-controls:focus-within {
  opacity: 1;
}
</style>
