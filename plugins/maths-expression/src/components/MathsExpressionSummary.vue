<script setup lang="ts">
/**
 * A maths expression question's accepted answers in the question list, each
 * rendered as maths by MathsLatex (never as Markdown), and how many answer
 * groups its results show at first.
 */
import type {MathsExpressionQuestion} from "../schemas.js";
import {useHostKit} from "../hostKit.js";

defineProps<{
  question: MathsExpressionQuestion
  idPrefix: string
}>();

const {MathsLatex} = useHostKit().components;
</script>

<template>
  <div>
    <p :id="`${idPrefix}-accepted-label`" class="text-body-2 font-weight-medium mb-1">
      {{ question.content.acceptedAnswers.length === 1 ? "Accepted answer" : "Accepted answers" }}
    </p>
    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ul class="list-unstyled d-flex flex-column ga-2" role="list" :aria-labelledby="`${idPrefix}-accepted-label`">
      <li v-for="(latex, index) in question.content.acceptedAnswers" :key="index" class="text-break">
        <MathsLatex :latex="latex"></MathsLatex>
      </li>
    </ul>
    <p class="text-body-2 text-medium-emphasis mt-1">Results show {{ question.content.maxGroups }} answer {{ question.content.maxGroups === 1 ? "group" : "groups" }} at first.</p>
  </div>
</template>
