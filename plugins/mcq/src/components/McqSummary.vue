<script setup lang="ts">
/**
 * A multiple-choice question's options in the question list, each rendered as
 * inline Markdown. Correct options say so in text ("Correct") beside an icon,
 * never by colour alone.
 */
import type {McqQuestion} from "../schemas.js";
import {computed} from "vue";
import {useHostKit} from "../hostKit.js";

const props = defineProps<{
  question: McqQuestion
  idPrefix: string
}>();

const {RichText} = useHostKit().components;

const correctCount = computed(() => props.question.content.options.filter((option) => option.correct).length);
</script>

<template>
  <div>
    <p :id="`${idPrefix}-options-label`" class="d-sr-only">Options</p>
    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ul class="list-unstyled d-flex flex-column ga-2" role="list" :aria-labelledby="`${idPrefix}-options-label`">
      <li v-for="option in question.content.options" :key="option.id" class="d-flex align-start ga-2">
        <v-icon
          :icon="option.correct ? 'mdi-check-circle' : 'mdi-circle-outline'"
          size="small"
          class="flex-0-0 mt-1"
          aria-hidden="true"
        ></v-icon>
        <span>
          <v-chip v-if="option.correct" size="x-small" variant="outlined" label class="text-caption font-weight-bold me-2">Correct<span class="d-sr-only">:</span></v-chip>
          <RichText :source="option.text" inline class="text-break"></RichText>
        </span>
      </li>
    </ul>
    <p v-if="correctCount === 0" class="text-body-2 text-medium-emphasis mt-1">No option is marked correct, so this works as a poll.</p>
  </div>
</template>
