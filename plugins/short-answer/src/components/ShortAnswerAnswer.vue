<script setup lang="ts">
/**
 * A student's answer to a short answer question: one text field named by the
 * prompt the shell shows above it, limited to the question's length. It is
 * plain text, never Markdown or maths, and Enter is left to the form around
 * it, which sends the answer. Once disabled it drops the length hint and
 * the counter: nothing can be typed, and Vuetify fades both below AA contrast.
 */
import { computed } from "vue";
import { SHORT_ANSWER_TYPE, type ShortAnswerAnswer, type ShortAnswerStudentQuestion } from "../schemas.js";

const props = defineProps<{
  question: ShortAnswerStudentQuestion
  idPrefix: string
  disabled?: boolean
}>();

const answer = defineModel<ShortAnswerAnswer>({ required: true });

const text = computed({
  get: () => answer.value.text,
  set: (typed: string | null) => {
    answer.value = { type: SHORT_ANSWER_TYPE, text: typed ?? "" };
  },
});

const maxLength = computed(() => props.question.content.maxLength);
const lengthHint = computed(() => (props.disabled ? undefined : `Up to ${maxLength.value} characters.`));
const counter = computed(() => (props.disabled ? false : maxLength.value));
</script>

<template>
  <v-text-field
    :id="`${idPrefix}-answer`"
    v-model="text"
    :aria-labelledby="`${idPrefix}-prompt`"
    :maxlength="maxLength"
    :counter="counter"
    :hint="lengthHint"
    persistent-hint
    :disabled="disabled"
    autocomplete="off"
    autocapitalize="off"
    autocorrect="off"
    spellcheck="false"
    enterkeyhint="send"
    variant="outlined"
  ></v-text-field>
</template>
