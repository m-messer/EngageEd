<script setup lang="ts">
/**
 * The results of one question in a past session's review, read when this
 * component first mounts, which is when its panel first opens. Closing the
 * panel keeps it mounted, so the tally is read once and shown again as it was.
 * The tally is drawn by the type's own results component, looked up in the
 * registry (ADR-015), against the question as the session showed it (ADR-010).
 * A question that needs a newer plugin is not read or shown, and a type that
 * is not installed or a read that fails says so here, in its own panel.
 */
import {errorMessage as toErrorMessage, errorStatus} from "@/api/client";
import {getQuestionResults} from "@/api/sessions";
import {installedPluginFailed, questionType, readingInstalledPlugins, useInstructorComponents} from "@/question-types";
import {QUESTION_NEEDS_NEWER_PLUGIN, type QuestionEnvelope, type QuestionResultsEnvelope} from "@engageed/shared";
import {computed, onBeforeUnmount, onMounted, ref} from "vue";

const props = defineProps<{ sessionId: string, question: QuestionEnvelope }>();

const results = ref<QuestionResultsEnvelope | null>(null);
const shownQuestion = ref<QuestionEnvelope>(props.question);
const loading = ref(false);
const error = ref("");
/** False after a 409, which the server gives for a type it cannot use: asking again cannot change it. */
const retryable = ref(true);

const {componentsOf, failedToLoad} = useInstructorComponents(() => [props.question.type]);
const components = computed(() => componentsOf(props.question.type));
const idPrefix = computed(() => `review-${props.question.id}`);

/** Why the type's results are not drawn: still loading, failed to load or not installed. */
const missingTypeNote = computed(() => {
  if (readingInstalledPlugins()) {
    return "Loading this question type…";
  }
  return installedPluginFailed(props.question.type)
    ? "This question type could not be loaded. Reload the page to try again."
    : "Results for this question type cannot be shown.";
});

/** Dropped replies: a reply that arrives after unmounting, or after a newer read began. */
let unmounted = false;
let latestRead = 0;

async function load() {
  const thisRead = ++latestRead;
  loading.value = true;
  error.value = "";
  retryable.value = true;
  try {
    const reply = await getQuestionResults(props.sessionId, props.question.id);
    if (unmounted || thisRead !== latestRead) {
      return;
    }
    results.value = reply.results;
    shownQuestion.value = reply.question;
  } catch (caught) {
    if (!unmounted && thisRead === latestRead) {
      error.value = toErrorMessage(caught);
      retryable.value = errorStatus(caught) !== 409;
    }
  } finally {
    if (!unmounted && thisRead === latestRead) {
      loading.value = false;
    }
  }
}

onMounted(() => {
  if (!props.question.needsNewerPlugin) {
    void load();
  }
});

onBeforeUnmount(() => {
  unmounted = true;
});
</script>

<template>
  <p v-if="question.needsNewerPlugin" class="text-body-1">{{ QUESTION_NEEDS_NEWER_PLUGIN }}</p>

  <template v-else>
    <div v-if="error" class="mb-3">
      <v-alert type="error" class="mb-2">{{ error }}</v-alert>
      <v-btn v-if="retryable" variant="outlined" @click="load">Try again</v-btn>
    </div>

    <div v-if="!results && loading" role="status">
      <p class="d-sr-only">Loading the results…</p>
      <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
    </div>

    <template v-else-if="results">
      <component
        :is="components.results"
        v-if="components"
        :question="shownQuestion"
        :results="results"
        :id-prefix="idPrefix"
      ></component>
      <p v-else-if="!questionType(question.type)" role="status" class="text-body-1">{{ missingTypeNote }}</p>
      <p v-else-if="failedToLoad(question.type)" role="alert" class="text-body-1">The results could not be shown. Reload the page to try again.</p>
    </template>
  </template>
</template>
