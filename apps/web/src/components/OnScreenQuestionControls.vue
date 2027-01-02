<script setup lang="ts">
/**
 * The instructor's controls for the question on students' screens, shown in
 * its item on the session page (ADR-011).
 *
 * Its phase is said in text, never by the item's border alone: "Open now",
 * or "Closed" with "Answer revealed" beside it while students can see the
 * answer. While open it offers Close question; while closed, Reveal answer
 * or Hide answer, and Clear question. The page sends the requests: this only
 * emits what the instructor chose. Anything in the default slot, such as the
 * page's button that reopens the question, joins the row of buttons.
 *
 * In either phase the switch "Show results on the projector" shows or hides
 * the results on the presenter view (ADR-017). It moves as soon as it is
 * pressed, and goes back to the session's value once the request ends or the
 * session changes, so a failed request never leaves it showing what is not so.
 */
import type { QuestionPhase } from "@engageed/shared";
import { ref, watch } from "vue";

const props = defineProps<{
  phase: QuestionPhase
  answerRevealed: boolean
  /** Whether the session shows the question's results on the projector. */
  resultsShown: boolean
  /** While a change is in flight. */
  disabled: boolean
}>();

const emit = defineEmits<{
  close: []
  reveal: [revealed: boolean]
  resultsShown: [shown: boolean]
  clear: []
}>();

/** The switch's position: the session's value, or what was pressed while the request is in flight. */
const resultsSwitch = ref(props.resultsShown);

watch(() => [props.resultsShown, props.disabled] as const, ([shown, disabled]) => {
  if (!disabled) {
    resultsSwitch.value = shown;
  }
});

function toggleResults(shown: boolean | null) {
  resultsSwitch.value = shown === true;
  emit("resultsShown", resultsSwitch.value);
}
</script>

<template>
  <div>
    <template v-if="phase === 'open'">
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

    <v-switch
      id="results-shown"
      :model-value="resultsSwitch"
      label="Show results on the projector"
      color="primary"
      inset
      hide-details
      class="mt-2"
      :disabled="disabled"
      @update:model-value="toggleResults"
    ></v-switch>
  </div>
</template>
