<script setup lang="ts">
/** What a student sees once the answers are revealed: their own rating, in words. A rating is never right or wrong. */
import { computed } from "vue";
import type { RatingAnswer, RatingScale } from "../schemas.js";

const props = defineProps<{
	question: { content: RatingScale };
	answer: RatingAnswer | null;
	idPrefix: string;
}>();

const { minimum, maximum } = props.question.content;
const text = computed(() => (props.answer === null ? "You did not give a rating." : `Your rating: ${props.answer.value} on a scale from ${minimum} to ${maximum}.`));
</script>

<template>
	<p :id="`${idPrefix}-rating`" class="text-body-1">{{ text }}</p>
</template>
