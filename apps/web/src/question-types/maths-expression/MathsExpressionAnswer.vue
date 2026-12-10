<script setup lang="ts">
/**
 * A student's answer to a maths expression question: the core maths answer,
 * sending LaTeX under this type.
 */
import MathsAnswer from "@/components/MathsAnswer.vue";
import type {MathsExpressionAnswer, MathsExpressionStudentQuestion} from "@engageed/shared";

defineProps<{
  question: MathsExpressionStudentQuestion
  idPrefix: string
  disabled?: boolean
}>();

defineEmits<{ "update:blocked": [blocked: boolean] }>();

const answer = defineModel<MathsExpressionAnswer>({ required: true });
</script>

<template>
  <MathsAnswer
    v-model="answer"
    answer-type="mathsExpression"
    :question-id="question.id"
    :id-prefix="idPrefix"
    :disabled="disabled"
    @update:blocked="$emit('update:blocked', $event)"
  ></MathsAnswer>
</template>
