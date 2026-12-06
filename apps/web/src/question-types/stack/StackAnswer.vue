<script setup lang="ts">
/**
 * A student's answer to a STACK question: the core maths answer,
 * sending LaTeX under this type.
 */
import MathsAnswer from "@/components/MathsAnswer.vue";
import type {StackAnswer, StackStudentQuestion} from "@engageed/shared";

defineProps<{
  question: StackStudentQuestion
  idPrefix: string
  disabled?: boolean
}>();

const answer = defineModel<StackAnswer>({ required: true });
</script>

<template>
  <MathsAnswer v-model="answer" answer-type="stack" :id-prefix="idPrefix" :disabled="disabled"></MathsAnswer>
</template>
