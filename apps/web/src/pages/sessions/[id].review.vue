<script setup lang="ts">
/**
 * A past session, reviewed: one collapsed panel for each question it showed,
 * in the order it showed them. Opening a panel reads that question's results
 * and draws them read-only with the type's own results view (see
 * `SessionReviewResults`). Nothing here changes the session, and no student
 * is named: only the counts the API gives.
 *
 * The session and its questions load one after the other, so a failed list
 * keeps the heading and the way back. Each load has a Try again, and a
 * reply that is no longer the latest, or that arrives after leaving, is dropped.
 */
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import {getSession, listSessionQuestions} from "@/api/sessions";
import InstructorLayout from "@/components/InstructorLayout.vue";
import RichText from "@/components/RichText.vue";
import SessionReviewResults from "@/components/SessionReviewResults.vue";
import {setPageTitle} from "@/router/navigation";
import {collectionPath} from "@/router/questionPaths";
import {DEFAULT_RETURN_TO as INSTRUCTOR_HOME_PATH, type Session, type SessionQuestion} from "@engageed/shared";
import {computed, onBeforeUnmount, ref, watch} from "vue";
import {useRoute} from "vue-router";

definePage({ meta: { requiresAuth: true, title: "Session review" } });

const NOT_FOUND_MESSAGE = "Session not found.";

const route = useRoute("/sessions/[id].review");

const startedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

const session = ref<Session | null>(null);
const shownQuestions = ref<SessionQuestion[]>([]);
const loading = ref(true);
const notFound = ref(false);
const loadError = ref("");
const questionsLoading = ref(false);
const questionsError = ref("");

let latestLoad = 0;

async function load() {
  const thisLoad = ++latestLoad;
  loading.value = true;
  notFound.value = false;
  loadError.value = "";
  questionsError.value = "";
  session.value = null;
  shownQuestions.value = [];
  try {
    const loaded = await getSession(route.params.id);
    if (thisLoad !== latestLoad) {
      return;
    }
    session.value = loaded;
    setPageTitle(`Review: ${loaded.collectionTitle}`);
    loading.value = false;
    await loadQuestions(thisLoad);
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
  questionsLoading.value = true;
  questionsError.value = "";
  try {
    const listed = await listSessionQuestions(route.params.id);
    if (thisLoad === latestLoad) {
      shownQuestions.value = listed;
    }
  } catch (error) {
    if (thisLoad === latestLoad) {
      questionsError.value = toErrorMessage(error);
    }
  } finally {
    if (thisLoad === latestLoad) {
      questionsLoading.value = false;
    }
  }
}

watch(() => route.params.id, load, { immediate: true });

onBeforeUnmount(() => {
  latestLoad++;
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
  return "Session review";
});

const startedText = computed(() => (session.value ? startedFormat.format(new Date(session.value.startedAt)) : ""));

function answersText(count: number): string {
  return `${count} ${count === 1 ? "answer" : "answers"}`;
}
</script>

<template>
  <InstructorLayout>
    <router-link
      :to="session ? collectionPath(session.collectionId) : INSTRUCTOR_HOME_PATH"
      class="text-inherit d-inline-flex align-center mb-4 text-body-1"
    >
      <v-icon icon="mdi-arrow-left" size="small" class="me-1" aria-hidden="true"></v-icon>
      {{ session ? "Back to collection" : "Back to your collections" }}
    </router-link>

    <h1 class="text-h4 text-break mb-2">{{ heading }}</h1>
    <p v-if="session" class="text-body-1 mb-4">Session on {{ startedText }}</p>

    <div v-if="loading" role="status">
      <p class="d-sr-only">Loading the session…</p>
      <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
    </div>

    <p v-else-if="notFound" class="text-body-1">
      It may have been deleted, or the link may be wrong.
      <router-link :to="INSTRUCTOR_HOME_PATH">Go to your collections</router-link>.
    </p>

    <div v-else-if="loadError">
      <v-alert type="error" class="mb-4">{{ loadError }}</v-alert>
      <v-btn variant="outlined" @click="load">Try again</v-btn>
    </div>

    <section v-else-if="session" aria-labelledby="review-questions-heading">
      <h2 id="review-questions-heading" class="text-h5 mb-2">Questions</h2>

      <div v-if="questionsLoading" role="status">
        <p class="d-sr-only">Loading the questions…</p>
        <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
      </div>

      <div v-else-if="questionsError">
        <v-alert type="error" class="mb-4">{{ questionsError }}</v-alert>
        <v-btn variant="outlined" @click="loadQuestions()">Try again</v-btn>
      </div>

      <p v-else-if="shownQuestions.length === 0" class="text-body-1">This session did not show any questions.</p>

      <v-expansion-panels v-else multiple>
        <v-expansion-panel v-for="(shown, index) in shownQuestions" :key="shown.question.id">
          <v-expansion-panel-title class="text-body-1">
            <span class="d-flex flex-column ga-1 text-break">
              <span class="font-weight-bold">Question {{ index + 1 }}</span>
              <RichText :source="shown.question.prompt" class="text-body-1"></RichText>
              <span class="text-body-2">
                {{ answersText(shown.responseCount) }}<template v-if="shown.deleted">. Deleted from the collection</template>
              </span>
            </span>
          </v-expansion-panel-title>
          <v-expansion-panel-text>
            <SessionReviewResults :session-id="session.id" :question="shown.question"></SessionReviewResults>
          </v-expansion-panel-text>
        </v-expansion-panel>
      </v-expansion-panels>
    </section>
  </InstructorLayout>
</template>
