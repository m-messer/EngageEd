<script setup lang="ts">
/**
 * A student's answer to a maths expression question: the maths input, named
 * by the prompt the shell shows above it. It sends LaTeX, and shows an
 * answer already sent read-only once the question is closed.
 */
import MathInput from "@/components/MathInput.vue";
import type {MathsExpressionAnswer, MathsExpressionStudentQuestion} from "@engageed/shared";

const props = defineProps<{
  question: MathsExpressionStudentQuestion
  idPrefix: string
  disabled?: boolean
}>();

const answer = defineModel<MathsExpressionAnswer>({ required: true });

function update(latex: string) {
  answer.value = { type: "mathsExpression", latex };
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
