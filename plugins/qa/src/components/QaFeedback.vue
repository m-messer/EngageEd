<script setup lang="ts">
/**
 * A Q&A slot's feedback once its answer is revealed: it has no right answer,
 * so this only says where the questions went.
 */
defineProps<{
  question: unknown
  answer: unknown
  feedback: unknown
  idPrefix?: string
}>();
</script>

<template>
  <p class="text-body-1">This slot took questions, not answers. Ask your questions in the Q&amp;A panel.</p>
</template>
