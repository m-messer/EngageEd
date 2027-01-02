<script setup lang="ts">
/**
 * A Q&A slot's editor: there is nothing of the slot's own to edit, so it
 * says what the slot does. The prompt above it is the question's own.
 */
defineProps<{
  modelValue: unknown
  idPrefix: string
  readonly?: boolean
}>();
</script>

<template>
  <p :id="`${idPrefix}-qa-slot`" class="text-body-2">
    While this slot is on screen and open, students ask you questions instead of answering. The prompt above is what they see.
  </p>
</template>
