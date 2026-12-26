<script setup lang="ts">
/**
 * A student's answer to a maths expression question: the core maths answer,
 * sending LaTeX under this type.
 */
import type {MathsExpressionAnswer, MathsExpressionStudentQuestion} from "../schemas.js";
import {MATHS_EXPRESSION_TYPE} from "../schemas.js";
import {useHostKit} from "../hostKit.js";

defineProps<{
  question: MathsExpressionStudentQuestion
  idPrefix: string
  disabled?: boolean
}>();

defineEmits<{ "update:blocked": [blocked: boolean] }>();

const answer = defineModel<MathsExpressionAnswer>({ required: true });

const {MathsAnswer} = useHostKit().components;
</script>

<template>
  <MathsAnswer
    v-model="answer"
    :answer-type="MATHS_EXPRESSION_TYPE"
    :question-id="question.id"
    :id-prefix="idPrefix"
    :disabled="disabled"
    @update:blocked="$emit('update:blocked', $event)"
  ></MathsAnswer>
</template>
