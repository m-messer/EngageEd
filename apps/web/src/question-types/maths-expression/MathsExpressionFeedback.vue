<script setup lang="ts">
/**
 * What a student sees of a maths expression question's right answer once it is
 * revealed: its accepted answers as maths, and a note when their answer could
 * not be checked.
 */
import MathsAnswerFeedback from "@/components/MathsAnswerFeedback.vue";
import type {MathsExpressionAnswer, MathsExpressionFeedback, MathsExpressionStudentQuestion} from "@engageed/shared";

defineProps<{
  question: MathsExpressionStudentQuestion
  answer: MathsExpressionAnswer | null
  feedback: MathsExpressionFeedback
  idPrefix: string
}>();
</script>

<template>
  <MathsAnswerFeedback :accepted-answers="feedback.acceptedAnswers" :check-failed="feedback.checkFailed" :id-prefix="idPrefix"></MathsAnswerFeedback>
</template>
