<script setup lang="ts">
/**
 * The presenter view in the instructor's own signed-in window (ADR-017): the
 * whole window, with no app bar, for a lecture projector. It reads the
 * session's screen, then watches the session (`session:watch`) and keeps the
 * screen current by `createPresenterScreenState`, fetching it again whenever
 * a state cannot be drawn from what it holds and after every watch, as
 * anything may have changed while the connection was down. Each load, as on
 * moving to another session's view, starts a screen state of its own, so
 * nothing of the last session shows or is taken while the next loads. A
 * session that does not exist, or is another instructor's, says so and
 * watches nothing. Live updates that stop say so on the screen, beside the
 * reconnecting line.
 */
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import {getSessionScreen} from "@/api/sessions";
import PresenterScreen from "@/components/presenter/PresenterScreen.vue";
import {type LiveUpdatesStop, watchSession} from "@/realtime/sessionSocket";
import {createPresenterScreenState, type PresenterScreenState} from "@/realtime/presenterScreen";
import {DEFAULT_RETURN_TO as INSTRUCTOR_HOME_PATH} from "@engageed/shared";
import {computed, onBeforeUnmount, ref, shallowRef, watch} from "vue";
import {useRoute} from "vue-router";

definePage({ meta: { requiresAuth: true, title: "Presenter view" } });

const route = useRoute("/sessions/[id].present");

/** The screen state of the latest load. */
const state = shallowRef<PresenterScreenState | null>(null);
const loading = ref(true);
const notFound = ref(false);
const loadError = ref("");
const reconnecting = ref(false);
const stopped = ref<LiveUpdatesStop | null>(null);
const stoppedMessage = computed(() => {
  if (!stopped.value) {
    return null;
  }
  return stopped.value.reason === "error" ? stopped.value.message : "Live updates stopped because you were signed out.";
});

let latestLoad = 0;
let stopWatching: (() => void) | undefined;

async function fetchScreen(loadState: PresenterScreenState, thisLoad: number) {
  try {
    const screen = await getSessionScreen(route.params.id);
    if (thisLoad === latestLoad) {
      loadState.takeScreen(screen);
    }
  } catch {
    // The screen held stays; the next change or watch fetches it again.
  }
}

function startWatching(loadState: PresenterScreenState, sessionId: string, thisLoad: number) {
  stopWatching = watchSession(sessionId, {
    onState: loadState.takeState,
    onResults: loadState.takeResults,
    onConnectionChange: (connected) => {
      reconnecting.value = !connected;
    },
    onReconnect: () => undefined,
    onWatched: () => void fetchScreen(loadState, thisLoad),
    onStopped: (stop) => {
      reconnecting.value = false;
      stopped.value = stop;
    },
  });
}

async function load() {
  const thisLoad = ++latestLoad;
  stopWatching?.();
  stopWatching = undefined;
  loading.value = true;
  notFound.value = false;
  loadError.value = "";
  stopped.value = null;
  reconnecting.value = false;
  const loadState = createPresenterScreenState({ refetch: () => void fetchScreen(loadState, thisLoad) });
  state.value = loadState;
  try {
    const screen = await getSessionScreen(route.params.id);
    if (thisLoad !== latestLoad) {
      return;
    }
    loadState.takeScreen(screen);
    startWatching(loadState, screen.sessionId, thisLoad);
  } catch (error) {
    if (thisLoad !== latestLoad) {
      return;
    }
    if (errorStatus(error) === 404) {
      notFound.value = true;
    } else {
      loadError.value = toErrorMessage(error);
    }
  } finally {
    if (thisLoad === latestLoad) {
      loading.value = false;
    }
  }
}

watch(() => route.params.id, load, { immediate: true });

onBeforeUnmount(() => {
  latestLoad++;
  stopWatching?.();
});
</script>

<template>
  <div v-if="loading && !state?.screen.value" role="status" class="pa-6">
    <p class="text-body-1 mb-2">Loading the presenter view…</p>
    <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
  </div>

  <div v-else-if="notFound" class="pa-6">
    <h1 class="text-h4 mb-2">Session not found.</h1>
    <p class="text-body-1">
      It may have been deleted, or the link may be wrong.
      <router-link :to="INSTRUCTOR_HOME_PATH">Go to your collections</router-link>.
    </p>
  </div>

  <div v-else-if="loadError" class="pa-6">
    <h1 class="text-h4 mb-2">Presenter view</h1>
    <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
    <v-btn variant="outlined" @click="load">Try again</v-btn>
  </div>

  <PresenterScreen v-else-if="state?.screen.value" :screen="state.screen.value" :reconnecting="reconnecting" :notice="stoppedMessage"></PresenterScreen>
</template>
