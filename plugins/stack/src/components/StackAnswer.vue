<script setup lang="ts">
/**
 * A student's answer to a STACK question: the core maths answer,
 * sending LaTeX under this type.
 */
import type {StackAnswer, StackStudentQuestion} from "../schemas.js";
import {useHostKit} from "../hostKit.js";

defineProps<{
  question: StackStudentQuestion
  idPrefix: string
  disabled?: boolean
}>();

defineEmits<{ "update:blocked": [blocked: boolean] }>();

const answer = defineModel<StackAnswer>({ required: true });

const {MathsAnswer} = useHostKit().components;
</script>

<template>
  <MathsAnswer
    v-model="answer"
    answer-type="stack"
    :question-id="question.id"
    :id-prefix="idPrefix"
    :disabled="disabled"
    @update:blocked="$emit('update:blocked', $event)"
  ></MathsAnswer>
</template>
