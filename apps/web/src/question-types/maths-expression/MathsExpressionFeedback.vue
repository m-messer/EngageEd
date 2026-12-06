<script setup lang="ts">
/**
 * What a student sees of a maths expression question's right answer once it
 * is revealed: the feedback both checked maths types share, under this
 * type's own name.
 */
import CheckedMathsFeedback from "../checked-maths/CheckedMathsFeedback.vue";
import type {MathsExpressionAnswer, MathsExpressionFeedback, MathsExpressionStudentQuestion} from "@engageed/shared";

const props = defineProps<{
  question: MathsExpressionStudentQuestion
  answer: MathsExpressionAnswer | null
  feedback: MathsExpressionFeedback
  idPrefix: string
}>();
</script>

<template>
  <CheckedMathsFeedback v-bind="props"></CheckedMathsFeedback>
</template>
