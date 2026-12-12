<script setup lang="ts">
/**
 * The results of a maths expression question, for its instructor: the core
 * grouped results panel, showing the question's own number of groups at first.
 */
import type {MathsExpressionQuestion, MathsExpressionResults} from "../schemas.js";
import {useHostKit} from "../hostKit.js";

defineProps<{
  question: MathsExpressionQuestion
  results: MathsExpressionResults
  idPrefix: string
}>();

const {GroupedResults} = useHostKit().components;
</script>

<template>
  <GroupedResults :results="results" :max-groups="question.content.maxGroups" :id-prefix="idPrefix"></GroupedResults>
</template>
