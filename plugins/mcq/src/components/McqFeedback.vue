<script setup lang="ts">
/**
 * What a student sees of a multiple-choice question's right answer once it is
 * revealed (ADR-011), below their own read-only answer: each option, rendered
 * as inline Markdown, with "Correct answer" beside the right ones and "Your
 * choice" beside the ones they sent, each in words beside an icon, never by
 * colour alone. The shell shows the verdict and the explanation.
 */
import type {McqAnswer, McqFeedback, McqStudentQuestion} from "../schemas.js";
import {computed} from "vue";
import {useHostKit} from "../hostKit.js";

const props = defineProps<{
  question: McqStudentQuestion
  answer: McqAnswer | null
  feedback: McqFeedback
  idPrefix: string
}>();

const {RichText} = useHostKit().components;

const correct = computed(() => new Set(props.feedback.correctOptionIds));
const chosen = computed(() => new Set(props.answer?.optionIds ?? []));
</script>

<template>
  <div>
    <h2 :id="`${idPrefix}-feedback-options`" class="text-subtitle-1 font-weight-bold mb-2">Answers</h2>
    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ul class="list-unstyled d-flex flex-column ga-3" role="list" :aria-labelledby="`${idPrefix}-feedback-options`">
      <li v-for="option in question.content.options" :key="option.id" class="d-flex flex-wrap align-center ga-2">
        <RichText :source="option.text" inline class="text-body-1 text-break"></RichText>
        <span v-if="correct.has(option.id)" class="d-sr-only">,</span>
        <v-chip v-if="correct.has(option.id)" size="small" variant="outlined" label class="font-weight-bold">
          <v-icon icon="mdi-check-circle" start aria-hidden="true"></v-icon>Correct answer
        </v-chip>
        <span v-if="chosen.has(option.id)" class="d-sr-only">,</span>
        <v-chip v-if="chosen.has(option.id)" size="small" variant="outlined" label>
          <v-icon icon="mdi-account-check" start aria-hidden="true"></v-icon>Your choice
        </v-chip>
      </li>
    </ul>
  </div>
</template>
