<script setup lang="ts">
/**
 * A Q&A slot's results: it has no answers to tally, so this points to the
 * questions asked. It takes the projector's showCorrect and groupLimit
 * (ADR-017) so that neither becomes an attribute, and draws the same with
 * either, as it shows no correctness and no groups.
 */
withDefaults(defineProps<{
  question: unknown
  results: unknown
  showCorrect?: boolean
  groupLimit?: number
}>(), {showCorrect: true, groupLimit: undefined});
</script>

<template>
  <p class="text-body-1">The questions asked in this slot appear in the session's Q&amp;A list.</p>
</template>
