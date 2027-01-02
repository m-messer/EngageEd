<script setup lang="ts">
/**
 * A paired projector (ADR-017): the whole window, with no app bar, for a
 * device that never signs in, such as the lecture PC. It first asks whether
 * this browser is paired (`GET /api/presenters/me/screen`). Not paired, it
 * shows the pairing form; paired, the screen, kept current through
 * `presenter:watch` by `createPresenterScreenState`, which fetches the
 * screen again whenever a state cannot be drawn from what it holds.
 *
 * A projector that is disconnected (`presenter:disconnected`, a watch
 * refused as not paired, or a read that answers 401) closes its connection
 * and goes back to the form, saying so. Each pairing starts a fresh screen
 * state and connection, and `latestLoad` drops anything an older one answers.
 * A screen of another session, fetched or acked, means this browser was
 * paired again in another tab, so the page loads again under that pairing.
 */
import {errorMessage as toErrorMessage} from "@/api/client";
import {fetchPresenterScreen} from "@/api/presenters";
import PresenterPairingForm from "@/components/presenter/PresenterPairingForm.vue";
import PresenterScreen from "@/components/presenter/PresenterScreen.vue";
import {createPresenterScreenState, type PresenterScreenState} from "@/realtime/presenterScreen";
import {watchAsPresenter} from "@/realtime/presenterSocket";
import type {PresenterScreen as Screen} from "@engageed/shared";
import {computed, onBeforeUnmount, onMounted, ref, shallowRef} from "vue";

definePage({ meta: { title: "Present" } });

const stage = ref<"checking" | "unpaired" | "paired" | "failed">("checking");
const state = shallowRef<PresenterScreenState | null>(null);
/** This projector was paired, and has been disconnected since. */
const disconnected = ref(false);
const loadError = ref("");
const reconnecting = ref(false);
/** Why live updates stopped, other than being disconnected. */
const stoppedMessage = ref("");
const notice = computed(() => (stoppedMessage.value ? `Live updates have stopped. ${stoppedMessage.value}` : null));

let latestLoad = 0;
let stopWatching: (() => void) | undefined;

function stopLiveUpdates() {
  stopWatching?.();
  stopWatching = undefined;
}

function unpair(thisLoad: number) {
  if (thisLoad !== latestLoad) {
    return;
  }
  latestLoad++;
  stopLiveUpdates();
  state.value = null;
  disconnected.value = true;
  stage.value = "unpaired";
}

/** Takes a screen of the session this load watches; one of another session loads again. */
function takeScreenOf(sessionId: string, screen: Screen, thisLoad: number) {
  if (thisLoad !== latestLoad) {
    return;
  }
  if (screen.sessionId !== sessionId) {
    void load();
    return;
  }
  state.value?.takeScreen(screen);
}

async function refetch(sessionId: string, thisLoad: number) {
  try {
    const screen = await fetchPresenterScreen();
    if (thisLoad !== latestLoad) {
      return;
    }
    if (screen) {
      takeScreenOf(sessionId, screen, thisLoad);
    } else {
      unpair(thisLoad);
    }
  } catch {
    // The screen held stays; the next change or watch fetches it again.
  }
}

function begin(screen: Screen, thisLoad: number) {
  const sessionId = screen.sessionId;
  const screenState = createPresenterScreenState({ refetch: () => void refetch(sessionId, thisLoad) });
  screenState.takeScreen(screen);
  state.value = screenState;
  disconnected.value = false;
  reconnecting.value = false;
  stoppedMessage.value = "";
  stage.value = "paired";
  stopWatching = watchAsPresenter({
    onScreen: (acked) => takeScreenOf(sessionId, acked, thisLoad),
    onState: screenState.takeState,
    onResponseCount: screenState.takeResponseCount,
    onResults: screenState.takeResults,
    onConnectionChange: (connected) => {
      reconnecting.value = !connected;
    },
    onUnpaired: () => unpair(thisLoad),
    onStopped: (message) => {
      reconnecting.value = false;
      stoppedMessage.value = message;
    },
  });
}

async function load() {
  const thisLoad = ++latestLoad;
  stopLiveUpdates();
  stage.value = "checking";
  loadError.value = "";
  try {
    const screen = await fetchPresenterScreen();
    if (thisLoad !== latestLoad) {
      return;
    }
    if (screen) {
      begin(screen, thisLoad);
    } else {
      stage.value = "unpaired";
    }
  } catch (error) {
    if (thisLoad !== latestLoad) {
      return;
    }
    loadError.value = toErrorMessage(error);
    stage.value = "failed";
  }
}

onMounted(load);

onBeforeUnmount(() => {
  latestLoad++;
  stopLiveUpdates();
});
</script>

<template>
  <PresenterScreen v-if="stage === 'paired' && state?.screen.value" :screen="state.screen.value" :reconnecting="reconnecting" :notice="notice"></PresenterScreen>

  <v-container v-else class="fill-height">
    <v-sheet max-width="560" class="mx-auto w-100">
      <h1 class="text-h4 mb-4">Show a session on this screen</h1>

      <div v-if="stage === 'checking'" role="status">
        <p class="text-body-1 mb-2">Checking whether this screen is paired…</p>
        <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
      </div>

      <template v-else-if="stage === 'failed'">
        <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
        <v-btn variant="outlined" size="large" @click="load">Try again</v-btn>
      </template>

      <template v-else>
        <v-alert v-if="disconnected" type="info" class="mb-4">This projector was disconnected.</v-alert>
        <p class="text-body-1 mb-4">The instructor gets a code for this screen from the live session's page.</p>
        <PresenterPairingForm @paired="load"></PresenterPairingForm>
      </template>
    </v-sheet>
  </v-container>
</template>
