<script setup lang="ts">
/**
 * A past session, reviewed: one collapsed panel for each question it showed,
 * in the order it showed them, or in the order the collection had them when
 * shown, as the instructor chooses. Opening a panel reads that question's results
 * and draws them read-only with the type's own results view (see
 * `SessionReviewResults`). Nothing here changes the session, and no student
 * is named: only the counts the API gives.
 *
 * The session and its questions load one after the other, so a failed list
 * keeps the heading and the way back. Each load has a Try again, and a
 * reply that is no longer the latest, or that arrives after leaving, is dropped.
 *
 * Audience questions (F18) are read beside the questions: "Questions from
 * students" lists those asked outside any Q&A slot, grouped, when there are
 * any. Every panel lists the questions asked in it, whatever its type, and
 * those of a slot with no panel, as when the questions could not be read,
 * are listed under "Questions from students" too (see `QaSlotGroups`). The
 * text is plain text.
 */
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import {getSession, listSessionQa, listSessionQuestions} from "@/api/sessions";
import InstructorLayout from "@/components/InstructorLayout.vue";
import QaQuestionList from "@/components/QaQuestionList.vue";
import QaSlotGroups from "@/components/QaSlotGroups.vue";
import RichText from "@/components/RichText.vue";
import SessionReviewResults from "@/components/SessionReviewResults.vue";
import {setPageTitle} from "@/router/navigation";
import {collectionPath} from "@/router/questionPaths";
import {DEFAULT_RETURN_TO as INSTRUCTOR_HOME_PATH, type QaQuestion, type Session, type SessionQuestion} from "@engageed/shared";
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
const qaQuestions = ref<QaQuestion[]>([]);
const qaLoading = ref(false);
const qaError = ref("");

/** The audience questions asked outside any slot; a slot's own show in its panel. */
const sessionWideQa = computed(() => qaQuestions.value.filter((question) => question.questionId === null));

/**
 * The audience questions asked in a slot that has no panel. None while the
 * questions load, as their panels are not known yet.
 */
const qaWithoutPanel = computed(() => {
  if (questionsLoading.value) {
    return [];
  }
  const panelIds = new Set(shownQuestions.value.map((shown) => shown.question.id));
  return qaQuestions.value.filter((question) => question.questionId !== null && !panelIds.has(question.questionId));
});

/** The audience questions asked in that question. */
function qaAskedIn(questionId: string): QaQuestion[] {
  return qaQuestions.value.filter((question) => question.questionId === questionId);
}

type ReviewOrder = "shown" | "collection";
const order = ref<ReviewOrder>("shown");

/**
 * The questions as the API gave them, which is the order shown, or sorted by
 * the place each had in the collection when shown, ties kept in the order shown.
 * Panels are keyed by question, so switching never loses a panel's results.
 */
const orderedQuestions = computed(() => {
  if (order.value === "shown") {
    return shownQuestions.value;
  }
  return [...shownQuestions.value].sort(
    (first, second) => first.positionWhenShown - second.positionWhenShown || first.shownOrder - second.shownOrder,
  );
});

let latestLoad = 0;

async function load() {
  const thisLoad = ++latestLoad;
  loading.value = true;
  notFound.value = false;
  loadError.value = "";
  questionsError.value = "";
  session.value = null;
  shownQuestions.value = [];
  qaQuestions.value = [];
  qaError.value = "";
  try {
    const loaded = await getSession(route.params.id);
    if (thisLoad !== latestLoad) {
      return;
    }
    session.value = loaded;
    setPageTitle(`Review: ${loaded.collectionTitle}`);
    loading.value = false;
    await Promise.all([loadQuestions(thisLoad), loadQa(thisLoad)]);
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

async function loadQa(thisLoad = latestLoad) {
  qaLoading.value = true;
  qaError.value = "";
  try {
    const listed = await listSessionQa(route.params.id);
    if (thisLoad === latestLoad) {
      qaQuestions.value = listed;
    }
  } catch (error) {
    if (thisLoad === latestLoad) {
      qaError.value = toErrorMessage(error);
    }
  } finally {
    if (thisLoad === latestLoad) {
      qaLoading.value = false;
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

    <template v-else-if="session">
      <section v-if="sessionWideQa.length > 0 || qaWithoutPanel.length > 0 || qaError" class="mb-6" aria-labelledby="review-qa-heading">
        <h2 id="review-qa-heading" class="text-h5 mb-2">Questions from students</h2>
        <div v-if="qaError">
          <v-alert type="error" class="mb-4">{{ qaError }}</v-alert>
          <v-btn variant="outlined" :disabled="qaLoading" @click="loadQa()">Try again</v-btn>
        </div>
        <template v-else>
          <QaQuestionList v-if="sessionWideQa.length > 0 || qaWithoutPanel.length === 0" :questions="sessionWideQa" id-prefix="review-qa"></QaQuestionList>
          <QaSlotGroups :questions="qaWithoutPanel" id-prefix="review-qa-slot"></QaSlotGroups>
        </template>
      </section>

      <section aria-labelledby="review-questions-heading">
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

        <template v-else>
          <v-radio-group v-if="shownQuestions.length > 1" v-model="order" inline hide-details label="List the questions in this order" class="mb-2">
            <v-radio label="Order shown" value="shown"></v-radio>
            <v-radio label="Collection order" value="collection"></v-radio>
          </v-radio-group>

          <v-expansion-panels multiple>
            <v-expansion-panel v-for="(shown, index) in orderedQuestions" :key="shown.question.id">
              <!-- The title is a button, so the prompt, which can hold links and code, sits below it. -->
              <v-expansion-panel-title class="text-body-1">
                <span class="d-flex flex-column ga-1 text-break">
                  <span class="font-weight-bold">Question {{ index + 1 }}</span>
                  <span class="text-body-2">
                    {{ answersText(shown.responseCount) }}<template v-if="shown.deleted">. Deleted from the collection</template>
                  </span>
                </span>
              </v-expansion-panel-title>
              <!-- An unreadable question says so where its prompt would be, so it shows before the panel is opened. -->
              <p v-if="shown.unreadable" class="text-body-1 px-6 pb-4">
                This question's content cannot be read, so nothing of it is shown and its results are not read.
              </p>
              <RichText v-else :source="shown.question.prompt" class="text-body-1 text-break px-6 pb-4"></RichText>
              <v-expansion-panel-text>
                <template v-if="shown.unreadable">
                  <p class="text-body-1">Its results are not shown.</p>
                  <QaQuestionList
                    v-if="qaAskedIn(shown.question.id).length > 0"
                    class="mt-3"
                    :questions="qaAskedIn(shown.question.id)"
                    :id-prefix="`review-${shown.question.id}-qa`"
                  ></QaQuestionList>
                </template>
                <SessionReviewResults v-else :session-id="session.id" :question="shown.question" :qa-questions="qaQuestions"></SessionReviewResults>
              </v-expansion-panel-text>
            </v-expansion-panel>
          </v-expansion-panels>
        </template>
      </section>
    </template>
  </InstructorLayout>
</template>
