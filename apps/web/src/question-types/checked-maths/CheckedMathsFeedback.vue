<script setup lang="ts">
/**
 * What a student sees of the right answer to a question whose maths a
 * checker checks once it is revealed (ADR-011, ADR-013), below their own
 * read-only answer: the accepted answers as maths (a STACK question's
 * teacher answer is its one accepted answer), and a note in words when their
 * answer could not be checked, which then has no verdict. The shell shows the
 * verdict and the explanation.
 */
import {LazyMathsLatex} from "@/components/LazyMathsLatex";
import type {CheckedMathsAnswer, CheckedMathsFeedback, CheckedMathsStudentQuestion} from "./types";

defineProps<{
  question: CheckedMathsStudentQuestion
  answer: CheckedMathsAnswer | null
  feedback: CheckedMathsFeedback
  idPrefix: string
}>();
</script>

<template>
  <div>
    <p v-if="feedback.checkFailed" class="d-flex align-start ga-2 text-body-1 mb-4">
      <v-icon icon="mdi-alert-circle-outline" class="flex-0-0" aria-hidden="true"></v-icon>
      <span>We could not check your answer, so it has no verdict. Compare it with the accepted answers below.</span>
    </p>
    <h2 :id="`${idPrefix}-feedback-accepted`" class="text-subtitle-1 font-weight-bold mb-2">
      {{ feedback.acceptedAnswers.length === 1 ? "Accepted answer" : "Accepted answers" }}
    </h2>
    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ul class="list-unstyled d-flex flex-column ga-2" role="list" :aria-labelledby="`${idPrefix}-feedback-accepted`">
      <li v-for="(latex, index) in feedback.acceptedAnswers" :key="index" class="text-body-1 text-break">
        <LazyMathsLatex :latex="latex"></LazyMathsLatex>
      </li>
    </ul>
  </div>
</template>
