<script setup lang="ts">
/**
 * A STACK question's teacher answer in the question list, rendered as maths
 * by MathsLatex (never as Markdown), the answer test by its label, and how
 * many answer groups its results show at first.
 */
import type {StackQuestion} from "../schemas.js";
import {useHostKit} from "../hostKit.js";
import {answerTestLabel} from "../answerTests.js";

defineProps<{
  question: StackQuestion
  idPrefix: string
}>();

const {MathsLatex} = useHostKit().components;
</script>

<template>
  <div>
    <p :id="`${idPrefix}-teacher-label`" class="text-body-2 font-weight-medium mb-1">Teacher answer</p>
    <div class="text-break" role="group" :aria-labelledby="`${idPrefix}-teacher-label`">
      <MathsLatex :latex="question.content.teacherAnswer"></MathsLatex>
    </div>
    <p class="text-body-2 mt-1">Answer test: {{ answerTestLabel(question.content.answerTest) }}.</p>
    <p class="text-body-2 text-medium-emphasis mt-1">Results show {{ question.content.maxGroups }} answer {{ question.content.maxGroups === 1 ? "group" : "groups" }} at first.</p>
  </div>
</template>
