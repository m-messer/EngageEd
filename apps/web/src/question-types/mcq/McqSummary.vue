<script setup lang="ts">
/**
 * A multiple-choice question's options in the question list. Correct options
 * say so in text ("Correct") beside an icon, never by colour alone.
 */
import type {McqQuestion} from "@engageed/shared";
import {computed} from "vue";

const props = defineProps<{
  question: McqQuestion
  idPrefix: string
}>();

const correctCount = computed(() => props.question.content.options.filter((option) => option.correct).length);
</script>

<template>
  <div class="mcq-summary">
    <p :id="`${idPrefix}-options-label`" class="d-sr-only">Options</p>
    <ul class="option-list" role="list" :aria-labelledby="`${idPrefix}-options-label`">
      <li
        v-for="option in question.content.options"
        :key="option.id"
        class="option-item"
        :class="{ 'option-item--correct': option.correct }"
      >
        <v-icon
          :icon="option.correct ? 'mdi-check-circle' : 'mdi-circle-outline'"
          size="small"
          class="option-icon"
          aria-hidden="true"
        ></v-icon>
        <span class="option-body">
          <strong v-if="option.correct" class="correct-tag">Correct<span class="d-sr-only">:</span></strong>
          <span class="option-text">{{ option.text }}</span>
        </span>
      </li>
    </ul>
    <p v-if="correctCount === 0" class="text-body-2 text-medium-emphasis mt-1">No option is marked correct, so this works as a poll.</p>
  </div>
</template>

<style scoped>
.option-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.option-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.option-icon {
  flex: 0 0 auto;
  margin-top: 2px;
}

.option-body {
  min-width: 0;
}

.option-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.correct-tag {
  display: inline-block;
  margin-inline-end: 6px;
  padding: 0 6px;
  border: 1px solid currentColor;
  border-radius: 4px;
  font-size: 0.8125rem;
}
</style>
