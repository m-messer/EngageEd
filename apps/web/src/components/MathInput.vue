<script setup lang="ts">
/**
 * The maths answer box (ADR-005, F12): MathLive's math-field, which shows the
 * maths as it is typed and holds it as LaTeX, the v-model. It is named by the
 * element the caller gives, the question's prompt, and on a phone brings up
 * MathLive's maths keyboard when it has focus. MathLive loads after the
 * component; until then a placeholder named by the same element stands in,
 * and if it cannot load the student is told so.
 */
import { onMounted, ref } from "vue";
import { loadMathLive } from "@/content/mathlive";

withDefaults(defineProps<{
  modelValue: string
  /** The id of the element that names the input. */
  labelledby: string
  /** Shows an answer already sent, which cannot be changed. */
  readonly?: boolean
}>(), { readonly: false });

const emit = defineEmits<{
  "update:modelValue": [latex: string]
}>();

const loaded = ref(false);
const failed = ref(false);

function onInput(event: Event) {
  emit("update:modelValue", (event.target as HTMLInputElement).value);
}

onMounted(async () => {
  try {
    await loadMathLive();
    loaded.value = true;
  } catch {
    failed.value = true;
  }
});
</script>

<template>
  <!-- readOnly as a property: MathLive reads any read-only attribute, even "false", as read-only. -->
  <math-field
    v-if="loaded"
    :aria-labelledby="labelledby"
    :value.prop="modelValue"
    :readOnly.prop="readonly"
    math-virtual-keyboard-policy="auto"
    class="maths-input d-block w-100 text-h6 pa-2 rounded bg-surface"
    @input="onInput"
  ></math-field>
  <div
    v-else
    role="textbox"
    aria-readonly="true"
    :aria-busy="!failed"
    :aria-labelledby="labelledby"
    class="maths-input text-h6 pa-2 rounded"
  >{{ modelValue }}</div>
  <v-alert v-if="failed" type="error" variant="tonal" role="alert" class="mt-2">
    The maths input could not load. Check your connection and reload the page.
  </v-alert>
</template>

<style scoped>
/*
 * Vuetify has no utility for a minimum height, and its border utility is too
 * faint to mark a control. The box is a 48px touch target, outlined as
 * Vuetify's outlined fields are in both themes rather than in MathLive's fixed
 * grey, with the app's focus ring (main.scss covers only its own selectors).
 */
.maths-input {
  min-height: 48px;
  border: 1px solid rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}

math-field.maths-input:focus-within {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}
</style>
