<script setup lang="ts">
/** A Q&A slot in the question list, below its number and prompt. */
defineProps<{
  question: unknown
  idPrefix: string
}>();
</script>

<template>
  <p class="text-body-2">Q&amp;A</p>
</template>
