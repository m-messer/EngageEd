<script setup lang="ts">
/**
 * The results of a question whose maths a checker checks, for its
 * instructor: the core grouped results panel, showing the question's own
 * number of groups at first.
 */
import GroupedResults from "@/components/GroupedResults.vue";
import type {CheckedMathsQuestion, CheckedMathsResults} from "./types";

defineProps<{
  question: CheckedMathsQuestion
  results: CheckedMathsResults
  idPrefix: string
}>();
</script>

<template>
  <GroupedResults :results="results" :max-groups="question.content.maxGroups" :id-prefix="idPrefix"></GroupedResults>
</template>
