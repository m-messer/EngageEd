<script setup lang="ts">
/**
 * What a student sees of the right answer to a question type whose answer is
 * maths once it is revealed (ADR-011, ADR-013), below their own read-only
 * answer: the accepted answers as maths, and a note in words when their
 * answer could not be checked, which then has no verdict. The shell shows the
 * verdict and the explanation.
 */
import {LazyMathsLatex} from "@/components/LazyMathsLatex";
import { computed } from "vue";

const props = defineProps<{
  /** The accepted answers as LaTeX, in order. */
  acceptedAnswers: readonly string[]
  /** Whether the student's answer could not be checked. */
  checkFailed: boolean
  idPrefix: string
}>();

/** The heading and the note name the accepted answers in the singular when there is one. */
const oneAccepted = computed(() => props.acceptedAnswers.length === 1);
</script>

<template>
  <div>
    <p v-if="checkFailed" class="d-flex align-start ga-2 text-body-1 mb-4">
      <v-icon icon="mdi-alert-circle-outline" class="flex-0-0" aria-hidden="true"></v-icon>
      <span>We could not check your answer, so it has no verdict. Compare it with the {{ oneAccepted ? "accepted answer" : "accepted answers" }} below.</span>
    </p>
    <h2 :id="`${idPrefix}-feedback-accepted`" class="text-subtitle-1 font-weight-bold mb-2">
      {{ oneAccepted ? "Accepted answer" : "Accepted answers" }}
    </h2>
    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ul class="list-unstyled d-flex flex-column ga-2" role="list" :aria-labelledby="`${idPrefix}-feedback-accepted`">
      <li v-for="(latex, index) in acceptedAnswers" :key="index" class="text-body-1 text-break">
        <LazyMathsLatex :latex="latex"></LazyMathsLatex>
      </li>
    </ul>
  </div>
</template>
