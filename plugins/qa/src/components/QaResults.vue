<script setup lang="ts">
/** A Q&A slot's results: it has no answers to tally, so this points to the questions asked. */
defineProps<{
  question: unknown
  results: unknown
}>();
</script>

<template>
  <p class="text-body-1">The questions asked in this slot appear in the session's Q&amp;A list.</p>
</template>
