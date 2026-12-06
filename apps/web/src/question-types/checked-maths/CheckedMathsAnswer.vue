<script setup lang="ts">
/**
 * A student's answer to a question whose maths a checker checks (a maths
 * expression or a STACK question): the maths input, named by the prompt the
 * shell shows above it. It sends LaTeX under the question's own type, and
 * shows an answer already sent read-only once the question is closed.
 */
import MathInput from "@/components/MathInput.vue";
import type {CheckedMathsAnswer, CheckedMathsStudentQuestion} from "./types";

const props = defineProps<{
  question: CheckedMathsStudentQuestion
  idPrefix: string
  disabled?: boolean
}>();

const answer = defineModel<CheckedMathsAnswer>({ required: true });

function update(latex: string) {
  answer.value = { type: props.question.type, latex };
}
</script>

<template>
  <MathInput
    :model-value="answer.latex"
    :labelledby="`${props.idPrefix}-prompt`"
    :readonly="disabled"
    @update:model-value="update"
  ></MathInput>
</template>
