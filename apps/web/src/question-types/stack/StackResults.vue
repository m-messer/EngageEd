<script setup lang="ts">
/**
 * The results of a STACK question, for its instructor: the core
 * grouped results panel, showing the question's own number of groups at first.
 */
import type {StackQuestion, StackResults} from "@engageed/shared";
import {useHostKit} from "./hostKit";

defineProps<{
  question: StackQuestion
  results: StackResults
  idPrefix: string
}>();

const {GroupedResults} = useHostKit().components;
</script>

<template>
  <GroupedResults :results="results" :max-groups="question.content.maxGroups" :id-prefix="idPrefix"></GroupedResults>
</template>
