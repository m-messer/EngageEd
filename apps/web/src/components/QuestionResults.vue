<script setup lang="ts">
/**
 * One question's results on the instructor's session page: which question,
 * whether it is open, how many responded, and the type's own results
 * component, looked up in the registry once the type's components have
 * loaded (ADR-015; this shell never names a type).
 * While the first results load it says so; a failed fetch shows the
 * server's message with Try again, beside any results already held. A type
 * not registered shows as loading while the installed list is read (ADR-016).
 *
 * A Q&A slot has no answers to count and is never given to this: the live
 * page lists its audience questions with the session's own (F18b).
 */
import RichText from "@/components/RichText.vue";
import {QUESTION_TYPE_FAILED_NOTE, questionTypeFailed, questionTypeLoading, questionType, useInstructorComponents} from "@/question-types";
import type {QuestionEnvelope, QuestionResultsEnvelope} from "@engageed/shared";
import {computed} from "vue";

const props = defineProps<{
  question: QuestionEnvelope
  /** Its number in the collection, from 1. */
  number: number
  open: boolean
  results: QuestionResultsEnvelope | null
  loading: boolean
  error: string
}>();

defineEmits<{ retry: [] }>();

const installed = computed(() => questionType(props.question.type) !== undefined);
const {componentsOf, failedToLoad} = useInstructorComponents(() => [props.question.type]);
const components = computed(() => componentsOf(props.question.type));

/** Why the type is not here: still loading, failed to load or not installed. */
const missingTypeNote = computed(() => {
  if (questionTypeLoading(props.question.type)) {
    return "Loading this question type…";
  }
  return questionTypeFailed(props.question.type)
    ? QUESTION_TYPE_FAILED_NOTE
    : "Results for this question type cannot be shown.";
});

const responses = computed(() => {
  const count = props.results?.responseCount ?? 0;
  return `${count} ${count === 1 ? "response" : "responses"}`;
});
</script>

<template>
  <section id="question-results" aria-labelledby="question-results-heading">
    <h2 id="question-results-heading" class="text-h5 mb-2">Results</h2>
    <!-- The hidden punctuation keeps the parts apart when read out: Vue drops the spaces between tags. -->
    <p class="text-body-1 mb-1">
      <span class="font-weight-bold">Question {{ number }}</span><span class="d-sr-only">,</span>
      <span class="ms-2">
        <v-icon :icon="open ? 'mdi-access-point' : 'mdi-lock-outline'" size="small" class="me-1" aria-hidden="true"></v-icon>{{ open ? "Open now" : "Closed" }}<span class="d-sr-only">.</span>
      </span>
    </p>
    <RichText :source="question.prompt" class="text-break text-body-1 mb-3"></RichText>

    <div v-if="error" class="mb-3">
      <v-alert type="error" class="mb-2">{{ error }}</v-alert>
      <v-btn id="question-results-retry" variant="outlined" @click="$emit('retry')">Try again</v-btn>
    </div>

    <div v-if="!results && loading" role="status">
      <p class="d-sr-only">Loading the results…</p>
      <v-progress-linear indeterminate aria-hidden="true"></v-progress-linear>
    </div>

    <template v-else-if="results">
      <p id="question-results-count" class="text-h6 mb-3">{{ responses }}</p><span class="d-sr-only">.</span>
      <component
        :is="components.results"
        v-if="components"
        :question="question"
        :results="results"
        id-prefix="question-results"
      ></component>
      <p v-else-if="!installed" role="status" class="text-body-1">{{ missingTypeNote }}</p>
      <p v-else-if="failedToLoad(question.type)" role="alert" class="text-body-1">The results could not be shown. Reload the page to try again.</p>
    </template>
  </section>
</template>
