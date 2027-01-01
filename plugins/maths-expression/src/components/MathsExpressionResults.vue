<script setup lang="ts">
/**
 * The results of a maths expression question, for its instructor: the core
 * grouped results panel, showing the question's own number of groups at first.
 * The projector's showCorrect and groupLimit pass through to it (ADR-017).
 */
import type {MathsExpressionQuestion, MathsExpressionResults} from "../schemas.js";
import {useHostKit} from "../hostKit.js";

withDefaults(defineProps<{
  question: MathsExpressionQuestion
  results: MathsExpressionResults
  idPrefix: string
  showCorrect?: boolean
  groupLimit?: number
}>(), {showCorrect: true, groupLimit: undefined});

const {GroupedResults} = useHostKit().components;
</script>

<template>
  <GroupedResults
    :results="results"
    :max-groups="question.content.maxGroups"
    :id-prefix="idPrefix"
    :show-correct="showCorrect"
    :group-limit="groupLimit"
  ></GroupedResults>
</template>
