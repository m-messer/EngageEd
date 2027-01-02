<script setup lang="ts">
/**
 * What a student sees in place of an answer while a Q&A slot is on screen.
 * A slot takes questions, not answers, and core shows its own Q&A panel up
 * front, so this only points there.
 */
defineProps<{
  question: unknown
  modelValue?: unknown
  disabled?: boolean
  idPrefix?: string
}>();
</script>

<template>
  <p class="text-body-1">Ask your questions in the Q&amp;A panel.</p>
</template>
