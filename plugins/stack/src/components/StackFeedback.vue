<script setup lang="ts">
/**
 * What a student sees of a STACK question's right answer once it is
 * revealed: its accepted answers as maths, and a note when their answer could
 * not be checked.
 */
import type {StackAnswer, StackFeedback, StackStudentQuestion} from "../schemas.js";
import {useHostKit} from "../hostKit.js";

defineProps<{
  question: StackStudentQuestion
  answer: StackAnswer | null
  feedback: StackFeedback
  idPrefix: string
}>();

const {MathsAnswerFeedback} = useHostKit().components;
</script>

<template>
  <MathsAnswerFeedback :accepted-answers="feedback.acceptedAnswers" :check-failed="feedback.checkFailed" :id-prefix="idPrefix"></MathsAnswerFeedback>
</template>
