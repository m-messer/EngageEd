<script setup lang="ts">
/**
 * A live session, as its instructor runs it: the join code, the status, the
 * collection's questions with Open, the controls of the question on screen
 * (see `OnScreenQuestionControls`), and End session.
 *
 * The question on screen is open or closed (ADR-011). Closing keeps it on
 * students' screens; while closed its answer can be revealed or hidden, it
 * can be reopened with its own Open button, another can be opened in its
 * place, and Clear question takes it off. A 409 means the session changed
 * elsewhere first: the page shows the API's message and refetches.
 *
 * Changes made through this page come back in the REST response. Changes
 * made elsewhere (another tab or browser) arrive over Socket.IO as
 * `session:state`; when the connection drops the page says so, and on
 * reconnect it rewatches (the ack carries the state) and refetches.
 *
 * Stale responses: every load bumps `latestLoad` (as does unmounting), and a
 * load's results are applied only if no newer load has started. Pushes, acks
 * and responses can arrive out of order, so the page keeps whichever session
 * state has the latest `updatedAt` and drops older ones (equal is a no-op).
 *
 * Results: when a question opens (here, elsewhere, or already open at load)
 * its results are fetched and shown, and the instructor room's
 * `session:results` pushes keep them current; every successful watch
 * refetches them, since pushes sent before it were missed. They stay after
 * the question closes or leaves the screen, until another opens (see `useLiveResults`). They are
 * drawn against the question as this session showed it, which the results
 * reply carries, not the question as it is now (ADR-010).
 *
 * Pins: while live, the session's pins are fetched on load and whenever the
 * open question changes, and a question edited since the session pinned it
 * says beside its Open button what reopening shows (see `useSessionPins`).
 *
 * Q&A (F18): the Q&A region switches Q&A on and sets its limit (see
 * `SessionQaControls`), live or ended, disabled once ended. While no Q&A slot
 * is on screen, `session:state` says whether Q&A is on, so the controls
 * follow it; while one is, `qa.open` is the slot's and only the limit is
 * taken. The audience questions are read after every watch (on load once
 * ended), with the instructor room's pushes laid over them (see `useLiveQa`).
 * "Questions from students" is one list of every audience question of the
 * session, asked in a slot or not, grouped alike, each group asked in a slot
 * saying "Asked during: <the slot's prompt>" in plain text. The list shows
 * once Q&A has been on or a slot has been on screen in this page's lifetime,
 * when there are questions to show, or when they could not be read, and
 * stays after Q&A is switched off or the slot is cleared.
 *
 * A Q&A slot (F18b) works like session Q&A, not like a question: its item
 * says "Q&A open now" and offers only Clear question, and it has no results
 * section, live or cleared. While one is on screen the Q&A switch is
 * disabled, with a note saying why (see `SessionQaControls`). A slot is known
 * by its loaded plugin or by the newest state saying so, never by its type.
 */
import {signInUrl} from "@/api/auth";
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import {listQuestions} from "@/api/questions";
import {closeQuestion, endSession, getSession, isNewer, setAnswerRevealed, setCurrentQuestion} from "@/api/sessions";
import InstructorLayout from "@/components/InstructorLayout.vue";
import OnScreenQuestionControls from "@/components/OnScreenQuestionControls.vue";
import QaQuestionList from "@/components/QaQuestionList.vue";
import QuestionResults from "@/components/QuestionResults.vue";
import RichText from "@/components/RichText.vue";
import SessionQaControls from "@/components/SessionQaControls.vue";
import {isAudienceQuestionType, useInstructorComponents} from "@/question-types";
import {useLiveQa} from "@/realtime/liveQa";
import {useLiveResults} from "@/realtime/liveResults";
import {useSessionPins} from "@/realtime/sessionPins";
import {type LiveUpdatesStop, watchSession} from "@/realtime/sessionSocket";
import {setPageTitle} from "@/router/navigation";
import {collectionPath} from "@/router/questionPaths";
import {sessionReviewPath} from "@/router/sessionPaths";
import {DEFAULT_RETURN_TO as INSTRUCTOR_HOME_PATH, joinPath, type QuestionEnvelope as Question, type Session, type SessionState} from "@engageed/shared";
import QRCode from "qrcode";
import {computed, nextTick, onBeforeUnmount, ref, watch} from "vue";
import {useRoute} from "vue-router";

definePage({ meta: { requiresAuth: true, title: "Session" } });

const NOT_FOUND_MESSAGE = "Session not found.";

const route = useRoute("/sessions/[id]");

const session = ref<Session | null>(null);
const questions = ref<Question[]>([]);
const loading = ref(true);
const notFound = ref(false);
const loadError = ref("");
const questionsError = ref("");
/** An action that failed; announced assertively. */
const actionError = ref("");
/** An open, close, reveal, clear or end request in flight. */
const busy = ref(false);
/**
 * "connecting" until the first connect, or "unreachable" if that fails;
 * "lost" whenever the connection is down after that. Both are being retried.
 * "stopped" once live updates gave up for good, with the reason in `liveStop`.
 */
const connection = ref<"connecting" | "unreachable" | "connected" | "lost" | "stopped">("connecting");
/** Why live updates stopped; shown in its own alert, so an action's error never replaces it. */
const liveStop = ref<LiveUpdatesStop | null>(null);

const pageHeading = ref<HTMLElement | null>(null);
const questionsHeading = ref<HTMLElement | null>(null);

const liveResults = useLiveResults(() => session.value?.id ?? null);
const {results: shownResults, loading: resultsLoading, error: resultsError} = liveResults;
const sessionPins = useSessionPins(() => session.value?.id ?? null);
const liveQa = useLiveQa(() => session.value?.id ?? null);
/** Q&A has been on at some point while this page was open: the list stays from then on. */
const qaEverOn = ref(false);
const slotEverOnScreen = ref(false);
/** Whether the newest state said a slot is on screen, with that state's stamp. */
const stateSlot = ref<{ updatedAt: string, slot: boolean } | null>(null);

let latestLoad = 0;
let stopWatching: (() => void) | null = null;

function stopLiveUpdates() {
  stopWatching?.();
  stopWatching = null;
}

async function load() {
  const thisLoad = ++latestLoad;
  const id = route.params.id;
  stopLiveUpdates();
  loading.value = true;
  notFound.value = false;
  loadError.value = "";
  questionsError.value = "";
  actionError.value = "";
  session.value = null;
  questions.value = [];
  liveResults.reset();
  sessionPins.reset();
  liveQa.reset();
  qaEverOn.value = false;
  slotEverOnScreen.value = false;
  stateSlot.value = null;
  try {
    const loaded = await getSession(id);
    if (thisLoad !== latestLoad) {
      return;
    }
    session.value = loaded;
    setPageTitle(`Session: ${loaded.collectionTitle}`);
    // A live session's questions are read once watched, since pushes only arrive from then on.
    if (loaded.status !== "live") {
      void liveQa.refetch();
    }
    await loadQuestions(thisLoad);
    if (thisLoad !== latestLoad) {
      return;
    }
    if (loaded.status === "live") {
      startLiveUpdates(loaded.id, thisLoad);
    }
  } catch (error) {
    if (thisLoad !== latestLoad) {
      return;
    }
    if (errorStatus(error) === 404) {
      notFound.value = true;
      setPageTitle("Session not found");
    } else {
      loadError.value = toErrorMessage(error);
    }
  } finally {
    if (thisLoad === latestLoad) {
      loading.value = false;
    }
  }
}

async function loadQuestions(thisLoad = latestLoad) {
  const current = session.value;
  if (!current) {
    return;
  }
  questionsError.value = "";
  try {
    const loaded = await listQuestions(current.collectionId);
    if (thisLoad !== latestLoad) {
      return;
    }
    questions.value = loaded;
  } catch (error) {
    if (thisLoad !== latestLoad) {
      return;
    }
    questionsError.value = toErrorMessage(error);
  }
}

/** Whether a state stamped `updatedAt` may replace the one held. Ended is final: a "live" never undoes it. */
function supersedes(current: Session, status: SessionState["status"], updatedAt: string): boolean {
  if (current.status === "ended" && status === "live") {
    return false;
  }
  return isNewer(updatedAt, current.updatedAt);
}

/** Takes a state from a push or an ack, if it is newer than the one held. */
function applyState(state: SessionState) {
  const current = session.value;
  if (!current || state.sessionId !== current.id) {
    return;
  }
  // An ack of the change already held says the same things again, a slot among them.
  const held = stateSlot.value;
  if (!held || !isNewer(held.updatedAt, state.updatedAt)) {
    stateSlot.value = { updatedAt: state.updatedAt, slot: state.qa.slot };
  }
  if (!supersedes(current, state.status, state.updatedAt)) {
    return;
  }
  session.value = {
    ...current,
    status: state.status,
    currentQuestionId: state.currentQuestionId,
    questionPhase: state.questionPhase,
    answerRevealed: state.answerRevealed,
    updatedAt: state.updatedAt,
    qa: qaFromState(current.qa, state),
  };
}

/**
 * The Q&A settings a state implies. While a slot is on screen `open` is the
 * slot's, and once ended it is always false, so then only the limit is taken.
 */
function qaFromState(held: Session["qa"], state: SessionState): Session["qa"] {
  if (state.qa.slot || state.status !== "live") {
    return { enabled: held.enabled, perMinute: state.qa.perMinute };
  }
  return { enabled: state.qa.open, perMinute: state.qa.perMinute };
}

/**
 * Takes a session from a response. An older one keeps the state held, but its
 * collection title is still the title as of that response: titles are not
 * ordered by the session's `updatedAt`. One of the same change as the state
 * held gives its `qa` too: while a slot is on screen that change's
 * `session:state` says nothing of whether Q&A is on, and may arrive first.
 */
function applySession(updated: Session) {
  const current = session.value;
  if (!current || current.id !== updated.id || supersedes(current, updated.status, updated.updatedAt)) {
    session.value = updated;
    return;
  }
  const sameChange = current.status === updated.status && Date.parse(current.updatedAt) === Date.parse(updated.updatedAt);
  const qa = sameChange ? updated.qa : current.qa;
  if (current.collectionTitle !== updated.collectionTitle || qa.enabled !== current.qa.enabled || qa.perMinute !== current.qa.perMinute) {
    session.value = { ...current, collectionTitle: updated.collectionTitle, qa };
  }
}

/** After a reconnect: catch up on anything missed while disconnected. */
async function refresh(thisLoad: number) {
  const current = session.value;
  if (!current) {
    return;
  }
  try {
    const loaded = await getSession(current.id);
    if (thisLoad !== latestLoad || !session.value) {
      return;
    }
    applySession(loaded);
  } catch (error) {
    if (thisLoad !== latestLoad) {
      return;
    }
    actionError.value = toErrorMessage(error);
  }
}

function startLiveUpdates(sessionId: string, thisLoad: number) {
  connection.value = "connecting";
  liveStop.value = null;
  stopWatching = watchSession(sessionId, {
    onState: applyState,
    onConnectionChange: (connected) => {
      if (connection.value === "stopped") {
        return;
      }
      if (connected) {
        connection.value = "connected";
      } else if (connection.value === "connected") {
        connection.value = "lost";
      } else if (connection.value === "connecting") {
        connection.value = "unreachable";
      }
    },
    onReconnect: () => void refresh(thisLoad),
    onWatched: () => {
      void liveResults.refetch();
      void liveQa.refetch();
    },
    onResults: liveResults.take,
    onQaAsked: liveQa.takeAsked,
    onQaWithdrawn: (withdrawn) => liveQa.takeWithdrawn(withdrawn.id),
    onStopped: (stop) => {
      connection.value = "stopped";
      liveStop.value = stop;
    },
  });
}

watch(() => route.params.id, load, { immediate: true });

onBeforeUnmount(() => {
  latestLoad++;
  stopLiveUpdates();
  liveResults.reset();
  sessionPins.reset();
  liveQa.reset();
});

// A question opening shows its results; closing or clearing it leaves them shown.
watch(() => session.value?.currentQuestionId, (questionId) => {
  if (questionId) {
    liveResults.show(questionId);
  }
});

/**
 * The question whose results are shown, with its number, once the questions
 * have loaded. It is drawn as the session showed it, from the results reply,
 * since an edit since then may have changed its prompt or options; the
 * question as it is now stands in only until that reply arrives.
 */
const resultsQuestion = computed(() => {
  const index = questions.value.findIndex((question) => question.id === liveResults.questionId.value);
  if (index === -1) {
    return null;
  }
  const shown = liveResults.question.value ?? questions.value[index];
  // A slot has no results, live or cleared.
  return isSlot(questions.value[index]) ? null : { question: shown, number: index + 1 };
});

const isLive = computed(() => session.value?.status === "live");

// A question's type is loaded to know whether it is a Q&A slot.
useInstructorComponents(() => questions.value.map((question) => question.type));

watch(() => session.value?.qa.enabled, (enabled) => {
  if (enabled) {
    qaEverOn.value = true;
  }
}, { immediate: true });

/** The collection's prompts by question id, which name the slots a question was asked in. */
const promptsById = computed(() => new Map(questions.value.map((question) => [question.id, question.prompt])));

/**
 * Whether the state held says a Q&A slot is on screen. It is the server's
 * word, so it holds for a slot whose type this page has not registered, but
 * only while it is the state of the session as held.
 */
const slotFromState = computed(() => {
  const held = stateSlot.value;
  const current = session.value;
  return held !== null && held.slot && current !== null && isLive.value && Date.parse(held.updatedAt) === Date.parse(current.updatedAt);
});

/** Whether the question is a Q&A slot: as its loaded plugin says, or as the state says of the one on screen. */
function isSlot(question: Question): boolean {
  return isAudienceQuestionType(question.type) || (slotFromState.value && isOnScreen(question));
}

/** Whether a Q&A slot is on students' screens. */
const slotOnScreen = computed(() => slotFromState.value || questions.value.some((question) => isOnScreen(question) && isSlot(question)));

watch(slotOnScreen, (onScreen) => {
  if (onScreen) {
    slotEverOnScreen.value = true;
  }
}, { immediate: true });

/**
 * With Q&A never on, no slot shown and nothing to list the page says nothing
 * of a feature not in use, unless the read failed, which could be hiding
 * questions.
 */
const showQaList = computed(() => qaEverOn.value
  || slotEverOnScreen.value
  || liveQa.questions.value.length > 0
  || liveQa.error.value !== "");

/** Takes the session a Q&A save answers with. */
function takeQaSaved(updated: Session) {
  applySession(updated);
}

/** The question on students' screens, while live. */
function isOnScreen(question: Question): boolean {
  return isLive.value && session.value?.currentQuestionId === question.id;
}

/** Whether the question has an Open button: every question while live but the open one. */
function canOpen(question: Question): boolean {
  return isLive.value && !(isOnScreen(question) && session.value?.questionPhase === "open");
}

// Opening or clearing a question can pin or move a version: fetch the pins again.
// Keyed by a string, so a newer state with the same open question fetches nothing.
watch(() => (isLive.value && session.value ? `${session.value.id}/${session.value.currentQuestionId ?? ""}` : null), (key) => {
  if (key) {
    void sessionPins.refetch();
  }
});

/** The absolute join link students open, while live. */
const joinUrl = computed(() => (session.value && isLive.value ? `${window.location.origin}${joinPath(session.value.joinCode)}` : ""));
/** The join link's QR code as an SVG data URL. Its quiet zone and light modules are white, so it reads in both themes. */
const qrSrc = ref("");

watch(joinUrl, async (url) => {
  qrSrc.value = "";
  if (!url) {
    return;
  }
  try {
    const svg = await QRCode.toString(url, { type: "svg", margin: 4 });
    if (joinUrl.value === url) {
      qrSrc.value = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    }
  } catch {
    // No QR code: the join code and the link still show.
  }
}, { immediate: true });

// Once ended there is nothing more to hear.
watch(isLive, (live, wasLive) => {
  if (wasLive && !live) {
    stopLiveUpdates();
    connection.value = "connecting";
  }
});

/** One h1 in every state, so the router's focus-on-navigation lands on it straight away. */
const heading = computed(() => {
  if (session.value) {
    return session.value.collectionTitle;
  }
  if (notFound.value) {
    return NOT_FOUND_MESSAGE;
  }
  if (loading.value) {
    return "Loading the session…";
  }
  return "Session";
});

// Focus

function focusLost(): boolean {
  return !document.activeElement || document.activeElement === document.body;
}

async function focusById(id: string) {
  await nextTick();
  await nextTick();
  const element = document.getElementById(id);
  if (element && !(element as HTMLButtonElement).disabled) {
    element.focus();
  } else {
    questionsHeading.value?.focus();
  }
}

// A change from elsewhere can remove the control that had focus: keep focus on the page.
watch(() => [session.value?.status, session.value?.currentQuestionId, session.value?.questionPhase, session.value?.answerRevealed], async () => {
  await nextTick();
  await nextTick();
  if (focusLost() && !endOpen.value) {
    (questionsHeading.value ?? pageHeading.value)?.focus();
  }
});

// Announcing what is on screen

/** What changed on screen, from this page or elsewhere; read out politely, never on load. */
const phaseAnnouncement = ref("");

function questionLabel(questionId: string): string {
  const index = questions.value.findIndex((question) => question.id === questionId);
  return index === -1 ? "The question" : `Question ${index + 1}`;
}

/** The sentence for a change from `before` to `after` of the same session, or "" when nothing worth saying changed. */
function describePhaseChange(before: Session, after: Session): string {
  if (after.status !== "live") {
    return "";
  }
  if (after.currentQuestionId === null) {
    return before.currentQuestionId === null ? "" : `${questionLabel(before.currentQuestionId)} cleared.`;
  }
  const label = questionLabel(after.currentQuestionId);
  if (after.questionPhase === "open") {
    if (before.currentQuestionId === after.currentQuestionId && before.questionPhase === "open") {
      return "";
    }
    return `${label} open.`;
  }
  if (before.currentQuestionId !== after.currentQuestionId || before.questionPhase !== "closed") {
    return after.answerRevealed ? `${label} closed. Answer revealed.` : `${label} closed.`;
  }
  if (before.answerRevealed !== after.answerRevealed) {
    return after.answerRevealed ? "Answer revealed." : "Answer hidden.";
  }
  return "";
}

watch(session, (after, before) => {
  if (!after || !before || after.id !== before.id) {
    phaseAnnouncement.value = "";
    return;
  }
  const sentence = describePhaseChange(before, after);
  if (sentence) {
    phaseAnnouncement.value = sentence;
  }
});

// Open, close, reveal and clear

function openId(question: Question) {
  return `open-question-${question.id}`;
}

function pinNoteId(question: Question) {
  return `pin-note-${question.id}`;
}

/**
 * Sends one change to the session and takes the session it answers with.
 * Only one is in flight at a time, so a double click sends one request.
 */
async function change(send: (sessionId: string) => Promise<Session>, focusAfter: string | ((updated: Session) => string)) {
  const current = session.value;
  if (!current || busy.value) {
    return;
  }
  const thisLoad = latestLoad;
  busy.value = true;
  actionError.value = "";
  let focusId = "";
  try {
    const updated = await send(current.id);
    if (thisLoad !== latestLoad) {
      return;
    }
    applySession(updated);
    focusId = typeof focusAfter === "string" ? focusAfter : focusAfter(updated);
  } catch (error) {
    if (thisLoad !== latestLoad) {
      return;
    }
    actionError.value = toErrorMessage(error);
    // 409: it changed elsewhere first (ended, closed, reopened, cleared). Catch up so the controls match.
    if (errorStatus(error) === 409) {
      await refresh(thisLoad);
    }
  } finally {
    busy.value = false;
  }
  // Only now: the target is disabled while the request is in flight.
  if (focusId) {
    await focusById(focusId);
  }
}

function open(question: Question) {
  void change((sessionId) => setCurrentQuestion(sessionId, question.id), "close-question");
}

/**
 * Focus moves to the next step: Reveal answer, or Hide answer when the
 * question reveals on close. Closing and revealing name the question this page
 * shows on screen, so a stale page gets a 409 instead of changing another one.
 */
function close() {
  const questionId = session.value?.currentQuestionId;
  if (!questionId) {
    return;
  }
  void change((sessionId) => closeQuestion(sessionId, questionId), (updated) => (updated.answerRevealed ? "hide-answer" : "reveal-answer"));
}

function reveal(revealed: boolean) {
  const questionId = session.value?.currentQuestionId;
  if (!questionId) {
    return;
  }
  void change((sessionId) => setAnswerRevealed(sessionId, questionId, revealed), revealed ? "hide-answer" : "reveal-answer");
}

function clear(question: Question) {
  void change((sessionId) => setCurrentQuestion(sessionId, null), openId(question));
}

// End

const endOpen = ref(false);
/** Set when the end was confirmed, so closing the dialog does not send focus back to the End button. */
let confirming = false;

function askToEnd() {
  if (busy.value) {
    return;
  }
  confirming = false;
  endOpen.value = true;
}

watch(endOpen, async (isOpen) => {
  await nextTick();
  await nextTick();
  if (isOpen) {
    // Start on Cancel: the safe choice in a destructive confirmation.
    document.getElementById("end-session-cancel")?.focus();
  } else if (!confirming) {
    (document.getElementById("end-session") ?? pageHeading.value)?.focus();
  }
});

async function confirmEnd() {
  const current = session.value;
  confirming = true;
  endOpen.value = false;
  if (!current || busy.value) {
    return;
  }
  const thisLoad = latestLoad;
  busy.value = true;
  actionError.value = "";
  try {
    const ended = await endSession(current.id);
    if (thisLoad !== latestLoad) {
      return;
    }
    applySession(ended);
  } catch (error) {
    if (thisLoad !== latestLoad) {
      return;
    }
    actionError.value = toErrorMessage(error);
  } finally {
    busy.value = false;
  }
  await nextTick();
  await nextTick();
  (document.getElementById("end-session") ?? pageHeading.value)?.focus();
}
</script>

<template>
  <InstructorLayout>
    <router-link
      id="back-link"
      :to="session ? collectionPath(session.collectionId) : INSTRUCTOR_HOME_PATH"
      class="text-inherit d-inline-flex align-center mb-4 text-body-1"
    >
      <v-icon icon="mdi-arrow-left" size="small" class="me-1" aria-hidden="true"></v-icon>
      {{ session ? "Back to the collection" : "Back to your collections" }}
    </router-link>

    <h1 id="session-title" ref="pageHeading" tabindex="-1" class="text-h4 text-break mb-4">{{ heading }}</h1>

    <div v-if="loading" id="session-loading" role="status">
      <p class="d-sr-only">Loading the session…</p>
      <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
    </div>

    <div v-else-if="notFound" id="session-not-found">
      <p class="text-body-1">
        It may have been deleted, or the link may be wrong.
        <router-link :to="INSTRUCTOR_HOME_PATH">Go to your collections</router-link>.
      </p>
    </div>

    <div v-else-if="loadError" id="session-load-error">
      <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
      <v-btn id="session-retry" variant="outlined" @click="load">Try again</v-btn>
    </div>

    <template v-else-if="session">
      <dl class="d-flex flex-wrap gr-2 gc-8 mb-4">
        <div>
          <dt class="text-body-1">Status</dt>
          <dd id="session-status" class="text-h6">
            <v-icon :icon="isLive ? 'mdi-access-point' : 'mdi-stop-circle-outline'" size="small" class="me-1" aria-hidden="true"></v-icon>
            <!-- The trailing space keeps the word apart from the next fact in the page's text. -->
            {{ isLive ? "Live " : "Ended " }}
          </dd>
        </div>
        <div v-if="isLive">
          <dt class="text-body-1">Join code</dt>
          <dd id="join-code" class="join-code font-weight-bold">{{ session.joinCode }}</dd>
        </div>
      </dl>

      <div v-if="isLive" class="d-flex flex-wrap align-center ga-4 mb-4">
        <img v-if="qrSrc" id="join-qr" :src="qrSrc" alt="QR code for the join link" width="200" height="200">
        <p class="text-body-1 text-break flex-1-1">
          Students scan the code or open <span id="join-url" class="font-weight-bold">{{ joinUrl }}</span>
        </p>
      </div>

      <div id="session-announcements" role="status" aria-live="polite" aria-atomic="true">
        <p v-if="!isLive" id="session-ended" class="text-body-1 mb-4">
          This session has ended.
          <router-link :to="sessionReviewPath(session.id)">Review this session</router-link>
        </p>
        <p v-else-if="connection === 'lost'" id="connection-lost" class="text-body-1 text-break mb-4">
          <v-icon icon="mdi-wifi-off" size="small" class="me-1" aria-hidden="true"></v-icon>Connection lost. Changes made elsewhere will show once it is back. Reconnecting…
        </p>
        <p v-else-if="connection === 'unreachable'" id="connection-lost" class="text-body-1 text-break mb-4">
          <v-icon icon="mdi-wifi-off" size="small" class="me-1" aria-hidden="true"></v-icon>Not connected for live updates yet. Changes made elsewhere will show once it connects. Trying again…
        </p>
        <!-- Says what the alert below says first, so the two never disagree. -->
        <p v-else-if="connection === 'stopped'" id="live-updates-stopped-status" class="text-body-1 mb-4">
          <v-icon icon="mdi-wifi-off" size="small" class="me-1" aria-hidden="true"></v-icon>Live updates have stopped.
        </p>
        <!-- The question's own item already shows its phase in text, so this is for screen readers only. -->
        <p v-if="isLive && phaseAnnouncement" id="session-phase-announcement" class="d-sr-only">{{ phaseAnnouncement }}</p>
      </div>

      <v-alert v-if="isLive && liveStop" id="live-updates-stopped" type="error" class="mb-4">
        <template v-if="liveStop.reason === 'signed-out'">
          Live updates have stopped because you are signed out.
          <a :href="signInUrl(route.fullPath)" class="text-inherit font-weight-bold text-decoration-underline">Sign in again</a> to see changes made elsewhere.
        </template>
        <template v-else>Live updates have stopped. {{ liveStop.message }}</template>
      </v-alert>

      <v-alert v-if="actionError" id="session-action-error" type="error" class="mb-4">{{ actionError }}</v-alert>

      <div v-if="isLive" class="mb-6">
        <v-btn
          id="end-session"
          color="error"
          variant="outlined"
          size="large"
          prepend-icon="mdi-stop"
          :disabled="busy"
          @click="askToEnd"
        >End session</v-btn>
      </div>

      <SessionQaControls
        class="mb-6"
        :session-id="session.id"
        :settings="session.qa"
        :disabled="!isLive"
        :slot-on-screen="slotOnScreen"
        @saved="takeQaSaved"
      ></SessionQaControls>

      <section v-if="showQaList" id="session-qa-questions" class="mb-6" aria-labelledby="session-qa-questions-heading">
        <h2 id="session-qa-questions-heading" class="text-h5 mb-2">Questions from students</h2>
        <v-alert v-if="liveQa.error.value" id="session-qa-questions-error" type="error" class="mb-3">{{ liveQa.error.value }}</v-alert>
        <div v-if="!liveQa.loaded.value && liveQa.loading.value" role="status">
          <p class="d-sr-only">Loading the questions from students…</p>
          <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
        </div>
        <QaQuestionList
          v-else-if="liveQa.loaded.value || liveQa.questions.value.length > 0"
          :questions="liveQa.questions.value"
          :prompts="promptsById"
          announce
          id-prefix="session-qa"
        ></QaQuestionList>
        <v-btn v-if="liveQa.error.value" id="session-qa-questions-retry" variant="outlined" @click="liveQa.refetch()">Try again</v-btn>
      </section>

      <QuestionResults
        v-if="resultsQuestion"
        class="mb-6"
        :question="resultsQuestion.question"
        :number="resultsQuestion.number"
        :open="isOnScreen(resultsQuestion.question) && session.questionPhase === 'open'"
        :results="shownResults"
        :loading="resultsLoading"
        :error="resultsError"
        @retry="liveResults.refetch()"
      ></QuestionResults>

      <section id="session-questions" aria-labelledby="session-questions-heading">
        <h2 id="session-questions-heading" ref="questionsHeading" tabindex="-1" class="text-h5 mb-4">Questions</h2>

        <div v-if="questionsError" id="session-questions-error">
          <v-alert type="error" class="mb-4">{{ questionsError }}</v-alert>
          <v-btn id="session-questions-retry" variant="outlined" @click="loadQuestions()">Try again</v-btn>
        </div>

        <p v-else-if="questions.length === 0" class="text-body-1">This collection has no questions.</p>

        <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
        <ol v-else id="session-questions-list" class="list-unstyled d-flex flex-column ga-3" role="list">
          <li v-for="(question, index) in questions" :key="question.id">
            <!-- The mark is the "Open now" or "Closed" text; the thicker primary border only repeats it. -->
            <v-sheet :border="isOnScreen(question) ? 'primary opacity-100 lg' : true" rounded class="pa-3">
              <h3 class="text-subtitle-1 font-weight-bold">Question {{ index + 1 }}</h3>
              <RichText :source="question.prompt" class="text-break text-body-1 mb-2"></RichText>

              <!-- What reopening shows, beside every Open button: not while the question is open. -->
              <p v-if="canOpen(question) && sessionPins.noteFor(question.id)" :id="pinNoteId(question)" class="text-body-2 text-break mb-2">
                <v-icon icon="mdi-pencil" size="small" class="me-1" aria-hidden="true"></v-icon>{{ sessionPins.noteFor(question.id) }}
              </p>
              <OnScreenQuestionControls
                v-if="isOnScreen(question) && session.questionPhase"
                :phase="session.questionPhase"
                :answer-revealed="session.answerRevealed"
                :slot="isSlot(question)"
                :disabled="busy"
                @close="close"
                @reveal="reveal"
                @clear="clear(question)"
              >
                <v-btn
                  :id="openId(question)"
                  variant="outlined"
                  prepend-icon="mdi-replay"
                  :aria-label="`Open question ${index + 1}`"
                  :aria-describedby="sessionPins.noteFor(question.id) ? pinNoteId(question) : undefined"
                  :disabled="busy"
                  @click="open(question)"
                >Open</v-btn>
              </OnScreenQuestionControls>
              <template v-else-if="isLive">
                <v-btn
                  :id="openId(question)"
                  color="primary"
                  variant="flat"
                  prepend-icon="mdi-play"
                  :aria-label="`Open question ${index + 1}`"
                  :aria-describedby="sessionPins.noteFor(question.id) ? pinNoteId(question) : undefined"
                  :disabled="busy"
                  @click="open(question)"
                >Open</v-btn>
              </template>
            </v-sheet>
          </li>
        </ol>
      </section>
    </template>

    <v-dialog v-model="endOpen" max-width="560" aria-labelledby="end-session-heading">
      <v-card>
        <v-card-title id="end-session-heading" tag="h2" class="text-h6 text-wrap">End this session?</v-card-title>
        <v-card-text>
          Students will no longer be able to answer, and it cannot be started again.
        </v-card-text>
        <v-card-actions class="flex-wrap justify-end">
          <v-btn id="end-session-cancel" @click="endOpen = false">Cancel</v-btn>
          <v-btn id="end-session-confirm" color="error" variant="flat" @click="confirmEnd">End session</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </InstructorLayout>
</template>

<style scoped>
/*
 * Large enough to read from the back of a room, and still fits 360px.
 * Vuetify has no utility for a monospace font, a viewport-relative size,
 * letter spacing or this line height.
 */
.join-code {
  font-family: "Roboto Mono", ui-monospace, monospace;
  font-size: clamp(2.5rem, 12vw, 4rem);
  letter-spacing: 0.12em;
  line-height: 1.1;
}
</style>
