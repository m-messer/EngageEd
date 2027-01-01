<script setup lang="ts">
/**
 * A session's join link (and QR code). If this browser has already joined
 * that session (`GET /api/participants/me`), the student sees the waiting
 * view straight away, so a reload keeps their name; otherwise they give a
 * name and join here. While live, the page follows the session over the
 * socket: once a question opens it shows `StudentQuestion` in place of the
 * waiting view, following its phase and reveal (ADR-011); it stays, closed,
 * after the question is cleared until the next one, and the waiting view
 * says when the session ends. A participant of an earlier, ended
 * session with the same code gets the form, with a note that it has ended.
 *
 * Once a participant of a live session shows, it loads every installed
 * question type's code ahead of time (ADR-015), so nothing is fetched while
 * a question opens over a busy lecture hall's wifi. A preload that fails is
 * no reason to stop: the question loads its type's code again when it opens.
 * A type installed while the student is here (ADR-016) is loaded the same
 * way as soon as the page has it.
 *
 * Under whichever view shows, a joined student has the Q&A panel (F18),
 * which follows the session's `qa`: they may ask while it is open, and their
 * own questions stay listed, after the session ends too. While a Q&A slot is
 * on screen (`qa.slot`, F18b) there is no question card: the panel is led by
 * the slot's prompt, which the page reads from the student's question, only
 * when that question is the slot, and passes down, and the panel is open
 * whether or not the session's Q&A is on.
 * When the slot goes, the prompt goes with it, and the waiting view shows
 * unless a question replaced it. The panel stays one component through every
 * view, so what a student is typing survives a question opening or a slot
 * coming and going.
 */
import {currentQuestion, fetchParticipant} from "@/api/participants";
import JoinForm from "@/components/JoinForm.vue";
import StudentLayout from "@/components/StudentLayout.vue";
import StudentQa from "@/components/StudentQa.vue";
import StudentQuestion from "@/components/StudentQuestion.vue";
import StudentWaiting from "@/components/StudentWaiting.vue";
import {preloadQuestionTypes, questionTypes} from "@/question-types";
import {LIVE_UPDATES_UNAVAILABLE_MESSAGE} from "@/realtime/sessionSocket";
import {watchAsStudent} from "@/realtime/studentSocket";
import {focusPageHeading} from "@/router/navigation";
import {joinCodeSchema, type ParticipantSessionResponse, type SessionState} from "@engageed/shared";
import {computed, nextTick, onBeforeUnmount, ref, watch} from "vue";
import {useRoute} from "vue-router";

// Neither requiresAuth nor guestOnly: students never sign in, so the guard skips this page.
definePage({ meta: { title: "Join" } });

const route = useRoute("/join/[code]");

/** The code as stored (upper case), or as given when it is not a code: joining then says why. */
const code = computed(() => {
  const parsed = joinCodeSchema.safeParse(route.params.code);
  return parsed.success ? parsed.data : route.params.code;
});

const loading = ref(true);
const joined = ref<ParticipantSessionResponse | null>(null);
const liveUpdatesError = ref("");
/** This browser's participant is of an earlier session with this code, which has ended. */
const earlierEnded = ref(false);
/** A question has been open since this page showed the session: keep showing it, closed, until the next. */
const questionSeen = ref(false);
/** Set while the page shows a student who has just joined, so an open question's prompt takes focus. */
const arrived = ref(false);
/** The prompt of the Q&A slot on screen, once read from the student's question. */
const slotPrompt = ref<string | undefined>(undefined);
/** The join view's heading, which the router focuses while `me` loads. */
const joinHeading = ref<HTMLElement | null>(null);

// While a live session shows, and again whenever the registered types change.
watch(() => (joined.value?.session.status === "live" ? questionTypes() : null), (types) => {
  if (types) {
    preloadQuestionTypes().catch(() => {
      // The question loads its type's code itself when it opens.
    });
  }
});

let latestLoad = 0;
let stopWatching: (() => void) | null = null;

function stopLiveUpdates() {
  stopWatching?.();
  stopWatching = null;
}

/** Takes a state from the socket. Ended is final, and the watch only passes on newer states. */
function applyState(state: SessionState) {
  const current = joined.value;
  if (!current || current.session.sessionId !== state.sessionId || current.session.status === "ended") {
    return;
  }
  joined.value = { ...current, session: { ...current.session, ...state } };
  if (state.status === "ended") {
    stopLiveUpdates();
  }
}

function show(participant: ParticipantSessionResponse) {
  stopLiveUpdates();
  joined.value = participant;
  questionSeen.value = false;
  earlierEnded.value = false;
  liveUpdatesError.value = "";
  if (participant.session.status !== "live") {
    return;
  }
  stopWatching = watchAsStudent(participant.session.sessionId, {
    onState: applyState,
    onStopped: (stop) => {
      liveUpdatesError.value = stop.reason === "error" ? stop.message : LIVE_UPDATES_UNAVAILABLE_MESSAGE;
    },
  });
}

async function load() {
  const thisLoad = ++latestLoad;
  stopLiveUpdates();
  joined.value = null;
  earlierEnded.value = false;
  loading.value = true;
  try {
    const participant = await fetchParticipant();
    if (thisLoad !== latestLoad) {
      return;
    }
    if (participant?.session.joinCode !== code.value) {
      return;
    }
    if (participant.session.status === "ended") {
      // Codes are unique only among sessions that have not ended, so this code may
      // now be another live session's: offer the form rather than the old session.
      earlierEnded.value = true;
    } else {
      // The heading the router focused is about to go: put focus on the one that replaces it.
      const hadFocus = joinHeading.value !== null && document.activeElement === joinHeading.value;
      show(participant);
      if (hadFocus) {
        await focusOnArrival(() => thisLoad === latestLoad);
      }
    }
  } catch {
    // Who this browser is could not be read: offer the form, and joining says what is wrong.
  } finally {
    if (thisLoad === latestLoad) {
      loading.value = false;
    }
  }
}

/**
 * Focus has just lost its place (the join view went): put it on the heading of
 * the view that replaced it. The waiting view's heading is there at once; an
 * open question's prompt is not until it loads, so `StudentQuestion` focuses it.
 */
async function focusOnArrival(stillCurrent: () => boolean = () => true) {
  arrived.value = true;
  await nextTick();
  arrived.value = false;
  if (stillCurrent() && !showQuestion.value) {
    focusPageHeading();
  }
}

/** Joined from the form on this page: the form, and the focused button, are gone. */
async function joinedHere(participant: ParticipantSessionResponse) {
  show(participant);
  await focusOnArrival();
}

/** A Q&A slot is on screen in a live session: the panel shows, led by its prompt, in place of a question. */
const slotOnScreen = computed(() => joined.value?.session.status === "live" && joined.value.session.qa.slot);
const showQuestion = computed(() => joined.value?.session.status === "live" && questionSeen.value && !slotOnScreen.value);

// A slot is not a question: it takes the question away, and clearing it leaves the waiting view.
watch(() => [joined.value?.session.currentQuestionId, slotOnScreen.value] as const, ([id, slot]) => {
  if (slot) {
    questionSeen.value = false;
  } else if (id) {
    questionSeen.value = true;
  }
});

let latestPromptRead = 0;

// The slot's prompt is read again whenever the question on screen changes, and goes with the slot.
watch(() => (slotOnScreen.value ? joined.value?.session.currentQuestionId : null), async (id) => {
  const thisRead = ++latestPromptRead;
  if (!id) {
    slotPrompt.value = undefined;
    return;
  }
  try {
    const current = await currentQuestion();
    if (thisRead === latestPromptRead) {
      // The student's question is whatever is on screen when it is read, which may already be the next one.
      slotPrompt.value = current.question?.id === id ? current.question.prompt : undefined;
    }
  } catch {
    // The panel still works without its prompt.
    if (thisRead === latestPromptRead) {
      slotPrompt.value = undefined;
    }
  }
}, { immediate: true });

watch(() => route.params.code, load, { immediate: true });

onBeforeUnmount(() => {
  latestLoad++;
  stopLiveUpdates();
});
</script>

<template>
  <StudentLayout>
    <StudentQuestion
      v-if="joined && showQuestion"
      :open-question-id="joined.session.currentQuestionId"
      :phase="joined.session.questionPhase"
      :answer-revealed="joined.session.answerRevealed"
      :title="joined.session.collectionTitle"
      :name="joined.participant.displayName"
      :focus-prompt="arrived"
    />
    <StudentWaiting
      v-else-if="joined"
      :name="joined.participant.displayName"
      :title="joined.session.collectionTitle"
      :ended="joined.session.status === 'ended'"
      :live-updates-error="liveUpdatesError"
      :in-slot="slotOnScreen"
    />
    <StudentQa
      v-if="joined"
      :key="joined.participant.id"
      :open="joined.session.status === 'live' && joined.session.qa.open"
      :ended="joined.session.status === 'ended'"
      :per-minute="joined.session.qa.perMinute"
      :prompt="slotPrompt"
    />
    <template v-if="!joined">
      <h1 ref="joinHeading" class="text-h4 mb-2">Join a session</h1>
      <div v-if="loading" id="join-loading" role="status">
        <p class="d-sr-only">Loading…</p>
        <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
      </div>
      <template v-else>
        <v-alert v-if="earlierEnded" id="join-earlier-ended" type="info" variant="tonal" class="mb-4">
          The session you joined before has ended. You can join this one below.
        </v-alert>
        <p class="text-body-1 mb-6">Enter the name to show as.</p>
        <JoinForm :code="code" @joined="joinedHere" />
      </template>
    </template>
  </StudentLayout>
</template>
