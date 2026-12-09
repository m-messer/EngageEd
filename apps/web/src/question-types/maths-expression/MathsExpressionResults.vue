<script setup lang="ts">
/**
 * The results of a maths expression question, for its instructor: the core
 * grouped results panel, showing the question's own number of groups at first.
 */
import GroupedResults from "@/components/GroupedResults.vue";
import type {MathsExpressionQuestion, MathsExpressionResults} from "@engageed/shared";

defineProps<{
  question: MathsExpressionQuestion
  results: MathsExpressionResults
  idPrefix: string
}>();
</script>

<template>
  <GroupedResults :results="results" :max-groups="question.content.maxGroups" :id-prefix="idPrefix"></GroupedResults>
</template>
