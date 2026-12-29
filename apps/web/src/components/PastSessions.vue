<script setup lang="ts">
import {errorMessage as toErrorMessage} from "@/api/client";
import {listSessionHistory} from "@/api/sessions";
import {sessionPath} from "@/router/sessionPaths";
import type {SessionSummary} from "@engageed/shared";
import {onBeforeUnmount, onMounted, ref} from "vue";

const props = defineProps<{ collectionId: string }>();

const startedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeStyle: "short" });

const sessions = ref<SessionSummary[]>([]);
const nextCursor = ref<string | null>(null);
const loading = ref(true);
const loadError = ref("");

/** Bumped on unmount so a reply that arrives afterwards is dropped. */
let unmounted = false;

async function loadPage(cursor?: string) {
  loading.value = true;
  loadError.value = "";
  try {
    const page = await listSessionHistory(props.collectionId, cursor);
    if (unmounted) {
      return;
    }
    sessions.value = cursor === undefined ? page.sessions : [...sessions.value, ...page.sessions];
    nextCursor.value = page.nextCursor;
  } catch (error) {
    if (!unmounted) {
      loadError.value = toErrorMessage(error);
    }
  } finally {
    if (!unmounted) {
      loading.value = false;
    }
  }
}

/** Retries the first page; a failed next page is tried again with Show more. */
function retry() {
  void loadPage();
}

function showMore() {
  if (nextCursor.value !== null && !loading.value) {
    void loadPage(nextCursor.value);
  }
}

function startedText(session: SessionSummary): string {
  return startedFormat.format(new Date(session.startedAt));
}

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function sessionLink(session: SessionSummary): string {
  return session.status === "live" ? sessionPath(session.id) : `${sessionPath(session.id)}/review`;
}

onMounted(() => loadPage());

onBeforeUnmount(() => {
  unmounted = true;
});
</script>

<template>
  <section id="past-sessions" aria-labelledby="past-sessions-heading" class="mt-8">
    <h2 id="past-sessions-heading" class="text-h5 mb-2">Past sessions</h2>

    <ul v-if="sessions.length > 0" class="pa-0 mb-2">
      <li v-for="session in sessions" :key="session.id" class="py-2">
        <router-link :to="sessionLink(session)" class="d-inline-block text-body-1 py-1">
          <span v-if="session.status === 'live'" class="font-weight-bold">Live now: </span>{{ startedText(session) }}
        </router-link>
        <div class="text-body-2">
          {{ plural(session.participantCount, "student", "students") }},
          {{ plural(session.shownQuestionCount, "question shown", "questions shown") }}
        </div>
      </li>
    </ul>

    <p v-else-if="!loading && !loadError" class="text-body-1">No sessions yet.</p>

    <div v-if="loading" role="status">
      <p class="d-sr-only">Loading past sessions…</p>
      <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
    </div>

    <div v-if="loadError">
      <v-alert type="error" class="mb-2">{{ loadError }}</v-alert>
      <v-btn v-if="nextCursor === null" variant="outlined" @click="retry">Try again</v-btn>
    </div>

    <v-btn v-if="nextCursor !== null" variant="outlined" :disabled="loading" @click="showMore">Show more</v-btn>
  </section>
</template>
