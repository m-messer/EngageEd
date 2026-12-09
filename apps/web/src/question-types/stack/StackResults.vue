<script setup lang="ts">
/**
 * The results of a STACK question, for its instructor: the core
 * grouped results panel, showing the question's own number of groups at first.
 */
import GroupedResults from "@/components/GroupedResults.vue";
import type {StackQuestion, StackResults} from "@engageed/shared";

defineProps<{
  question: StackQuestion
  results: StackResults
  idPrefix: string
}>();
</script>

<template>
  <GroupedResults :results="results" :max-groups="question.content.maxGroups" :id-prefix="idPrefix"></GroupedResults>
</template>
