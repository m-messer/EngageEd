<script setup lang="ts">
/**
 * A rating question's results, for its instructor: a row for each value on
 * the scale, with its count and share in words and a bar named by them, then
 * the mean to one decimal place. The mean is left out, in words, before anyone
 * has answered.
 */
import { computed } from "vue";
import type { RatingResults, RatingScale } from "../schemas.js";

const props = defineProps<{
	question: { content: RatingScale };
	results: RatingResults & { responseCount: number };
	idPrefix: string;
}>();

const rows = computed(() => {
	const { minimum, maximum, minimumLabel, maximumLabel } = props.question.content;
	const total = props.results.values.reduce((sum, { count }) => sum + count, 0);
	return props.results.values.map(({ value, count }) => {
		const percent = total > 0 ? Math.round((count / total) * 100) : 0;
		const label = value === minimum ? minimumLabel : value === maximum ? maximumLabel : "";
		return { value, label, count, percent, name: `Rating ${value}: ${count} of ${total} responses` };
	});
});

const meanText = computed(() => (props.results.mean === null ? "No ratings yet." : `Mean rating: ${props.results.mean.toFixed(1)}`));
</script>

<template>
	<div>
		<!-- role="list": Safari drops list semantics from a list with list-style: none. -->
		<ul class="list-unstyled d-flex flex-column ga-3" role="list">
			<li v-for="row in rows" :key="row.value">
				<div class="d-flex flex-wrap align-center gc-2 mb-1 text-body-1">
					<span class="font-weight-bold">{{ row.value }}<template v-if="row.label !== ''"> ({{ row.label }})</template></span>
					<!-- The hidden comma keeps the value and its count apart when read out: Vue drops the space between tags. -->
					<span><span class="d-sr-only">, </span>{{ row.count }} {{ row.count === 1 ? "response" : "responses" }}, {{ row.percent }}%</span>
				</div>
				<v-progress-linear :model-value="row.percent" :aria-label="row.name" color="primary" height="12" rounded></v-progress-linear>
			</li>
		</ul>
		<p :id="`${idPrefix}-mean`" class="text-h6 mt-3">{{ meanText }}</p>
	</div>
</template>
