<script setup lang="ts">
/**
 * The instructor's controls for the question on students' screens, shown in
 * its item on the session page (ADR-011).
 *
 * Its phase is said in text, never by the item's border alone: "Open now",
 * or "Closed" with "Answer revealed" beside it while students can see the
 * answer. While open it offers Close question; while closed, Reveal answer
 * or Hide answer, and Clear question. The page sends the requests: this only
 * emits what the instructor chose. A Q&A slot (`slot`) is not a question
 * to close or reveal: it says "Q&A open now" whatever the phase and offers
 * only Clear question. Anything in the default slot, such as the
 * page's button that reopens the question, joins the row of buttons.
 */
import type { QuestionPhase } from "@engageed/shared";

defineProps<{
  phase: QuestionPhase
  answerRevealed: boolean
  /** Whether the question is a Q&A slot, which offers only Clear question. */
  slot?: boolean
  /** While a change is in flight. */
  disabled: boolean
}>();

const emit = defineEmits<{
  close: []
  reveal: [revealed: boolean]
  clear: []
}>();
</script>

<template>
  <div>
    <template v-if="slot">
      <p class="text-body-1 font-weight-bold mb-2">
        <v-icon icon="mdi-access-point" size="small" class="me-1" aria-hidden="true"></v-icon>Q&amp;A open now
      </p>
      <v-btn
        id="clear-question"
        variant="outlined"
        prepend-icon="mdi-close"
        :disabled="disabled"
        @click="emit('clear')"
      >Clear question</v-btn>
    </template>

    <template v-else-if="phase === 'open'">
      <p class="text-body-1 font-weight-bold mb-2">
        <v-icon icon="mdi-access-point" size="small" class="me-1" aria-hidden="true"></v-icon>Open now
      </p>
      <v-btn
        id="close-question"
        variant="outlined"
        prepend-icon="mdi-close"
        :disabled="disabled"
        @click="emit('close')"
      >Close question</v-btn>
    </template>

    <template v-else>
      <div class="d-flex flex-wrap gc-6 mb-2">
        <p id="question-phase" class="text-body-1 font-weight-bold">
          <v-icon icon="mdi-lock-outline" size="small" class="me-1" aria-hidden="true"></v-icon>Closed
        </p>
        <p v-if="answerRevealed" id="answer-revealed" class="text-body-1 font-weight-bold">
          <v-icon icon="mdi-eye-outline" size="small" class="me-1" aria-hidden="true"></v-icon>Answer revealed
        </p>
      </div>
      <div class="d-flex flex-wrap ga-2">
        <v-btn
          v-if="answerRevealed"
          id="hide-answer"
          variant="outlined"
          prepend-icon="mdi-eye-off-outline"
          :disabled="disabled"
          @click="emit('reveal', false)"
        >Hide answer</v-btn>
        <v-btn
          v-else
          id="reveal-answer"
          color="primary"
          variant="flat"
          prepend-icon="mdi-eye-outline"
          :disabled="disabled"
          @click="emit('reveal', true)"
        >Reveal answer</v-btn>
        <v-btn
          id="clear-question"
          variant="outlined"
          prepend-icon="mdi-close"
          :disabled="disabled"
          @click="emit('clear')"
        >Clear question</v-btn>
        <slot></slot>
      </div>
    </template>
  </div>
</template>
