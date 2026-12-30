<script setup lang="ts">
/**
 * A short answer question in the question list: its first accepted answer as
 * text and how many more there are, or "Poll" when it has none.
 */
import type { ShortAnswerQuestion } from "../schemas.js";

defineProps<{
  question: ShortAnswerQuestion
  idPrefix: string
}>();
</script>

<template>
  <p v-if="question.content.acceptedAnswers.length === 0" class="text-body-2">Poll</p>
  <p v-else class="text-body-2 text-break">
    {{ question.content.acceptedAnswers[0] }}<template v-if="question.content.acceptedAnswers.length > 1"> (+{{ question.content.acceptedAnswers.length - 1 }} more)</template>
  </p>
</template>
