<script setup lang="ts">
/**
 * One question's results on the instructor's session page: which question,
 * whether it is open, how many responded, and the type's own results
 * component, looked up in the registry (this shell never names a type).
 * While the first results load it says so; a failed fetch shows the
 * server's message with Try again, beside any results already held.
 */
import RichText from "@/components/RichText.vue";
import {questionType, type StoredQuestionLike} from "@/question-types";
import type {QuestionResults} from "@engageed/shared";
import {computed} from "vue";

const props = defineProps<{
  question: StoredQuestionLike
  /** Its number in the collection, from 1. */
  number: number
  open: boolean
  results: QuestionResults | null
  loading: boolean
  error: string
}>();

defineEmits<{ retry: [] }>();

const definition = computed(() => questionType(props.question.type));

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
        :is="definition.results"
        v-if="definition"
        :question="question"
        :results="results"
        id-prefix="question-results"
      ></component>
      <p v-else class="text-body-1">Results for this question type cannot be shown.</p>
    </template>
  </section>
</template>
