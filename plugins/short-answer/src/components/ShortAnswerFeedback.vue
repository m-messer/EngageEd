<script setup lang="ts">
/**
 * What a student sees of a short answer question once it is revealed: their
 * own answer and the accepted answers, as plain text under headings with an
 * icon beside each, so nothing is told by colour alone. A poll has no
 * accepted answers, and a student who did not answer has no answer to show.
 */
import type { ShortAnswerAnswer, ShortAnswerFeedback, ShortAnswerStudentQuestion } from "../schemas.js";

defineProps<{
  question: ShortAnswerStudentQuestion
  answer: ShortAnswerAnswer | null
  feedback: ShortAnswerFeedback
  idPrefix: string
}>();
</script>

<template>
  <div class="d-flex flex-column ga-4">
    <section v-if="answer" :aria-labelledby="`${idPrefix}-your-answer`">
      <h2 :id="`${idPrefix}-your-answer`" class="text-subtitle-1 font-weight-medium">
        <v-icon icon="mdi-account" start aria-hidden="true"></v-icon>Your answer
      </h2>
      <p class="text-body-1 text-break">{{ answer.text }}</p>
    </section>
    <section v-if="feedback.acceptedAnswers.length > 0" :aria-labelledby="`${idPrefix}-accepted-answers`">
      <h2 :id="`${idPrefix}-accepted-answers`" class="text-subtitle-1 font-weight-medium">
        <v-icon icon="mdi-check-circle-outline" start aria-hidden="true"></v-icon>Accepted answers
      </h2>
      <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
      <ul class="list-unstyled" role="list">
        <li v-for="(accepted, index) in feedback.acceptedAnswers" :key="index" class="text-body-1 text-break">{{ accepted }}</li>
      </ul>
    </section>
  </div>
</template>
