<script setup lang="ts">
/**
 * The scale of a rating question: its two ends, as the instructor types them,
 * and what each end means. Rendered inside the editor shell's form, so the
 * rules, which are the plugin's own schemas, take part in its validation.
 */
import { computed } from "vue";
import { endOf, type RatingDraft } from "../draft.js";
import { useHostKit } from "../hostKit.js";
import { labelSchema, maximumSchema, minimumSchema } from "../schemas.js";

const props = defineProps<{
	idPrefix: string;
	readonly?: boolean;
}>();

const draft = defineModel<RatingDraft>({ required: true });

const { zodRule } = useHostKit();
const minimumRule = zodRule(minimumSchema);
const maximumRule = zodRule(maximumSchema);
const labelRule = zodRule(labelSchema);

/** Sets one field, sending a new draft rather than changing the one given. */
function set(field: keyof RatingDraft, value: string | null): void {
	draft.value = { ...draft.value, [field]: value ?? "" };
}

const hintId = computed(() => `${props.idPrefix}-scale-hint`);
</script>

<template>
	<fieldset class="border-0" :aria-describedby="hintId">
		<legend class="text-subtitle-1 font-weight-medium mb-1">Scale</legend>
		<p :id="hintId" class="text-body-2 mb-3">Students choose a whole number from the minimum to the maximum, each from 0 to 10. No rating is the right one.</p>
		<div class="d-flex flex-wrap ga-3">
			<v-text-field
				:id="`${idPrefix}-minimum`"
				:model-value="draft.minimum"
				label="Minimum"
				inputmode="numeric"
				:rules="[(value: string) => minimumRule(endOf(value))]"
				:readonly="readonly"
				required
				@update:model-value="set('minimum', $event)"
			></v-text-field>
			<v-text-field
				:id="`${idPrefix}-maximum`"
				:model-value="draft.maximum"
				label="Maximum"
				inputmode="numeric"
				:rules="[(value: string) => maximumRule(endOf(value))]"
				:readonly="readonly"
				required
				@update:model-value="set('maximum', $event)"
			></v-text-field>
		</div>
		<v-text-field
			:id="`${idPrefix}-minimum-label`"
			:model-value="draft.minimumLabel"
			label="Minimum label"
			hint="Optional. What the lowest rating means, such as Never."
			persistent-hint
			:rules="[(value: string) => labelRule(value)]"
			:readonly="readonly"
			class="mb-3"
			@update:model-value="set('minimumLabel', $event)"
		></v-text-field>
		<v-text-field
			:id="`${idPrefix}-maximum-label`"
			:model-value="draft.maximumLabel"
			label="Maximum label"
			hint="Optional. What the highest rating means, such as Always."
			persistent-hint
			:rules="[(value: string) => labelRule(value)]"
			:readonly="readonly"
			@update:model-value="set('maximumLabel', $event)"
		></v-text-field>
	</fieldset>
</template>
