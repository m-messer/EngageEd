<script setup lang="ts">
/** A rating question in the instructor's list: its scale and what the ends mean, as text. */
import { computed } from "vue";
import type { RatingScale } from "../schemas.js";

const props = defineProps<{
	question: { content: RatingScale };
	idPrefix: string;
}>();

const text = computed(() => {
	const { minimum, maximum, minimumLabel, maximumLabel } = props.question.content;
	const end = (value: number, label: string) => (label === "" ? `${value}` : `${value} (${label})`);
	return `Rating from ${end(minimum, minimumLabel)} to ${end(maximum, maximumLabel)}.`;
});
</script>

<template>
	<p :id="`${idPrefix}-summary`" class="text-body-2">{{ text }}</p>
</template>
