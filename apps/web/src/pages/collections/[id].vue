<script setup lang="ts">
import {getCollection} from "@/api/collections";
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import {startSession} from "@/api/sessions";
import InstructorLayout from "@/components/InstructorLayout.vue";
import {DEFAULT_RETURN_TO as INSTRUCTOR_HOME_PATH} from "@engageed/shared";
import QuestionList from "@/components/questions/QuestionList.vue";
import {setPageTitle} from "@/router/navigation";
import {sessionPath} from "@/router/sessionPaths";
import type {Collection} from "@engageed/shared";
import {computed, onBeforeUnmount, ref, watch} from "vue";
import {useRoute, useRouter} from "vue-router";

definePage({ meta: { requiresAuth: true, title: "Collection" } });

const NOT_FOUND_MESSAGE = "Collection not found.";

const route = useRoute("/collections/[id]");
const router = useRouter();

const collection = ref<Collection | null>(null);
const loading = ref(true);
const notFound = ref(false);
const loadError = ref("");

/**
 * Bumped by every load and on unmount. The page is reused when only the id
 * changes, so a slow response for the previous id must never land under the
 * new one's URL: a response is applied only if no newer load has started.
 */
let latestLoad = 0;

async function load() {
  const thisLoad = ++latestLoad;
  const id = route.params.id;
  loading.value = true;
  notFound.value = false;
  loadError.value = "";
  collection.value = null;
  try {
    const loaded = await getCollection(id);
    if (thisLoad !== latestLoad) return;
    collection.value = loaded;
    setPageTitle(loaded.title);
  } catch (error) {
    if (thisLoad !== latestLoad) return;
    if (errorStatus(error) === 404) {
      notFound.value = true;
      setPageTitle("Collection not found");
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
});

// Start session

/** The collection's number of questions, from the list; null while it is unknown. */
const questionCount = ref<number | null>(null);
const starting = ref(false);
const startError = ref("");

const noQuestions = computed(() => questionCount.value === 0);
const canStart = computed(() => (questionCount.value ?? 0) > 0 && !starting.value);

/** Goes to the new session, or to the collection's live one when it already has one. */
async function start() {
  const current = collection.value;
  if (!current || !canStart.value) return;
  starting.value = true;
  startError.value = "";
  try {
    const session = await startSession(current.id);
    await router.push(sessionPath(session.id));
  } catch (error) {
    startError.value = toErrorMessage(error);
  } finally {
    starting.value = false;
  }
}

/**
 * One h1 element in every state, so the router's focus-on-navigation lands on
 * it straight away and stays on it when the content arrives.
 */
const heading = computed(() => {
  if (collection.value) return collection.value.title;
  if (notFound.value) return NOT_FOUND_MESSAGE;
  if (loading.value) return "Loading the collection…";
  return "Collection";
});
</script>

<template>
  <InstructorLayout>
    <router-link id="back-home" :to="INSTRUCTOR_HOME_PATH" class="back-link d-inline-flex align-center mb-4 text-body-1">
      <v-icon icon="mdi-arrow-left" size="small" class="me-1" aria-hidden="true"></v-icon>Back to your collections
    </router-link>

    <h1 id="collection-title" tabindex="-1" class="collection-title text-h4 mb-4">{{ heading }}</h1>

    <div v-if="loading" id="collection-loading" role="status">
      <p class="d-sr-only">Loading the collection…</p>
      <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
    </div>

    <div v-else-if="notFound" id="collection-not-found">
      <p class="text-body-1">
        It may have been deleted, or the link may be wrong.
        <router-link :to="INSTRUCTOR_HOME_PATH">Go to your collections</router-link>.
      </p>
    </div>

    <div v-else-if="loadError" id="collection-load-error">
      <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
      <v-btn id="collection-retry" variant="outlined" @click="load">Try again</v-btn>
    </div>

    <!-- Keyed by id: another collection's list starts afresh and drops anything still in flight. -->
    <template v-else-if="collection">
      <div id="start-session-area" class="mb-6">
        <v-btn
          id="start-session"
          color="primary"
          size="large"
          prepend-icon="mdi-play"
          :disabled="!canStart"
          :loading="starting"
          :aria-describedby="noQuestions ? 'start-session-hint' : undefined"
          @click="start"
        >Start session</v-btn>
        <p v-if="noQuestions" id="start-session-hint" class="text-body-2 mt-2">
          Add a question before starting a session.
        </p>
        <v-alert v-if="startError" id="start-session-error" type="error" class="mt-4">{{ startError }}</v-alert>
      </div>

      <section id="collection-questions" aria-labelledby="questions-heading">
        <QuestionList :key="collection.id" :collection-id="collection.id" @count="questionCount = $event" />
      </section>
    </template>
  </InstructorLayout>
</template>

<style scoped>
.collection-title {
  overflow-wrap: anywhere;
}

.collection-title:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}

.back-link {
  color: inherit;
  min-height: 24px;
}

.back-link:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}
</style>
