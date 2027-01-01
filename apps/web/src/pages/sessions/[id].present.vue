<script setup lang="ts">
/**
 * The presenter view in the instructor's own signed-in window (ADR-017): the
 * whole window, with no app bar, for a lecture projector. It reads the
 * session's screen, then watches the session (`session:watch`) and keeps the
 * screen current by `createPresenterScreenState`, fetching it again whenever
 * a state cannot be drawn from what it holds and after every watch, as
 * anything may have changed while the connection was down. A session that
 * does not exist, or is another instructor's, says so and watches nothing.
 */
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import {getSessionScreen} from "@/api/sessions";
import PresenterScreen from "@/components/presenter/PresenterScreen.vue";
import {type LiveUpdatesStop, watchSession} from "@/realtime/sessionSocket";
import {createPresenterScreenState} from "@/realtime/presenterScreen";
import {DEFAULT_RETURN_TO as INSTRUCTOR_HOME_PATH} from "@engageed/shared";
import {onBeforeUnmount, ref, watch} from "vue";
import {useRoute} from "vue-router";

definePage({ meta: { requiresAuth: true, title: "Presenter view" } });

const route = useRoute("/sessions/[id].present");

const state = createPresenterScreenState({ refetch: () => void fetchScreen(latestLoad) });
const loading = ref(true);
const notFound = ref(false);
const loadError = ref("");
const reconnecting = ref(false);
const stopped = ref<LiveUpdatesStop | null>(null);

let latestLoad = 0;
let stopWatching: (() => void) | undefined;

async function fetchScreen(thisLoad: number) {
  try {
    const screen = await getSessionScreen(route.params.id);
    if (thisLoad === latestLoad) {
      state.takeScreen(screen);
    }
  } catch {
    // The screen held stays; the next change or watch fetches it again.
  }
}

function startWatching(sessionId: string, thisLoad: number) {
  stopWatching = watchSession(sessionId, {
    onState: state.takeState,
    onResults: state.takeResults,
    onConnectionChange: (connected) => {
      reconnecting.value = !connected;
    },
    onReconnect: () => undefined,
    onWatched: () => void fetchScreen(thisLoad),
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
  try {
    const screen = await getSessionScreen(route.params.id);
    if (thisLoad !== latestLoad) {
      return;
    }
    state.takeScreen(screen);
    startWatching(screen.sessionId, thisLoad);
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
  <div v-if="loading && !state.screen.value" role="status" class="pa-6">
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

  <template v-else-if="state.screen.value">
    <PresenterScreen :screen="state.screen.value" :reconnecting="reconnecting"></PresenterScreen>
    <v-alert v-if="stopped" type="warning" class="ma-4">
      {{ stopped.reason === "error" ? stopped.message : "Live updates stopped because you were signed out." }}
    </v-alert>
  </template>
</template>
