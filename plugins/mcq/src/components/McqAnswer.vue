<script setup lang="ts">
/**
 * A student's answer to a multiple-choice question: one radio per option in
 * a group, or, when the question allows several, checkboxes in a fieldset
 * headed "Select all that apply". Both are named by the prompt the shell
 * shows above them. Each option's text renders as inline Markdown inside its
 * input's own label, so the maths' MathML is part of the input's name.
 */
import type {McqAnswer, McqStudentQuestion} from "../schemas.js";
import {MCQ_TYPE} from "../schemas.js";
import {computed} from "vue";
import {useHostKit} from "../hostKit.js";

const props = defineProps<{
  question: McqStudentQuestion
  idPrefix: string
  disabled?: boolean
}>();

const {RichText} = useHostKit().components;

const answer = defineModel<McqAnswer>({ required: true });

const promptId = computed(() => `${props.idPrefix}-prompt`);
const hintId = computed(() => `${props.idPrefix}-select-all`);

const optionIds = computed({
  get: () => answer.value.optionIds,
  set: (ids: string[]) => {
    answer.value = { type: MCQ_TYPE, optionIds: ids };
  },
});

/** The radio group's value: the one chosen option, or none. */
const chosen = computed({
  get: () => answer.value.optionIds[0] ?? null,
  set: (id: string | null) => {
    optionIds.value = id === null ? [] : [id];
  },
});
</script>

<template>
  <fieldset
    v-if="question.content.allowMultiple"
    class="border-0"
    :aria-labelledby="`${promptId} ${hintId}`"
  >
    <legend :id="hintId" class="text-body-1 mb-2">Select all that apply</legend>
    <v-checkbox
      v-for="option in question.content.options"
      :id="`${idPrefix}-option-${option.id}`"
      :key="option.id"
      v-model="optionIds"
      :value="option.id"
      :disabled="disabled"
      hide-details
    >
      <template #label>
        <RichText :source="option.text" inline></RichText>
      </template>
    </v-checkbox>
  </fieldset>
  <v-radio-group
    v-else
    v-model="chosen"
    :aria-labelledby="promptId"
    :disabled="disabled"
    hide-details
  >
    <v-radio
      v-for="option in question.content.options"
      :id="`${idPrefix}-option-${option.id}`"
      :key="option.id"
      :value="option.id"
    >
      <template #label>
        <RichText :source="option.text" inline></RichText>
      </template>
    </v-radio>
  </v-radio-group>
</template>
