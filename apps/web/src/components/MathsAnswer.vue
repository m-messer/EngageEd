<script setup lang="ts" generic="AnswerType extends string">
/**
 * A student's answer as LaTeX to a question type whose answer is maths: the
 * maths input, named by the prompt the shell shows above it. It sends the
 * answer under the type its question type gives it, and shows an answer
 * already sent read-only once the question is closed.
 */
import MathInput from "@/components/MathInput.vue";

const props = defineProps<{
  /** The answer's type discriminator, which the question type supplies. */
  answerType: AnswerType
  idPrefix: string
  disabled?: boolean
}>();

const answer = defineModel<{ type: AnswerType, latex: string }>({ required: true });

function update(latex: string) {
  answer.value = { type: props.answerType, latex };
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
