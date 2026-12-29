<script setup lang="ts">
/**
 * A student's rating: one slider over the scale, named by the prompt the
 * shell shows above it, with what each end means said in words beside it and
 * the chosen number shown as text. The slider rests on the lowest value when
 * nothing is chosen, so until the student acts it says so and sends nothing.
 * Vuetify emits nothing for a move to the value a slider already has, so the
 * lowest value is chosen explicitly: by Home, and when a press or a touch
 * ends, which a tap on the lowest end would otherwise lose.
 */
import { computed } from "vue";
import { RATING_TYPE, type RatingAnswer, type RatingScale } from "../schemas.js";

/** The answer as the page keeps it: the plugin's own part beside the type core adds. */
type StoredAnswer = RatingAnswer & { type: string };

const props = defineProps<{
	question: { content: RatingScale };
	idPrefix: string;
	disabled?: boolean;
}>();

const answer = defineModel<StoredAnswer | null>({ default: null });

const scale = computed(() => props.question.content);
const hintId = computed(() => `${props.idPrefix}-scale`);
const chosen = computed(() => answer.value?.value ?? null);

const endsHint = computed(() => {
	const { minimum, maximum, minimumLabel, maximumLabel } = scale.value;
	const describe = (value: number, label: string) => (label === "" ? `${value}` : `${value} is ${label}`);
	return `${describe(minimum, minimumLabel)}, ${describe(maximum, maximumLabel)}.`;
});

const valueText = computed(() => (chosen.value === null ? "No rating chosen yet." : `${chosen.value} of ${scale.value.minimum} to ${scale.value.maximum}`));

function choose(value: number): void {
	if (!props.disabled) {
		answer.value = { type: RATING_TYPE, value };
	}
}

function onKeydown(event: KeyboardEvent): void {
	if (event.key === "Home") {
		choose(scale.value.minimum);
	}
}
</script>

<template>
	<div class="rating-answer">
		<v-slider
			:model-value="chosen ?? scale.minimum"
			:min="scale.minimum"
			:max="scale.maximum"
			:step="1"
			:disabled="disabled"
			:thumb-size="32"
			:thumb-label="chosen === null ? false : 'always'"
			:aria-labelledby="`${idPrefix}-prompt`"
			:aria-describedby="hintId"
			:aria-valuetext="valueText"
			hide-details
			show-ticks="always"
			color="primary"
			@update:model-value="choose"
			@end="choose"
			@keydown="onKeydown"
		></v-slider>
		<p :id="hintId" class="d-flex justify-space-between ga-4 text-body-1">
			<span class="text-start text-break">{{ scale.minimum }}<template v-if="scale.minimumLabel !== ''">: {{ scale.minimumLabel }}</template></span>
			<span class="text-end text-break">{{ scale.maximum }}<template v-if="scale.maximumLabel !== ''">: {{ scale.maximumLabel }}</template></span>
		</p>
		<p class="text-h6 mt-2">
			<template v-if="chosen === null">No rating chosen yet.</template>
			<template v-else>Your rating: {{ chosen }}</template>
		</p>
	</div>
</template>

<!-- Scoped, and kept to this: the host's styles cannot reach the thumb's focus, and the archive's web.css exists to carry a plugin's own. -->
<style scoped>
.rating-answer :deep(.v-slider-thumb:focus-visible) {
	outline: 3px solid rgb(var(--v-theme-primary));
	outline-offset: 3px;
}
</style>
