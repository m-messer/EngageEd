<script setup lang="ts">
/**
 * A multiple-choice question's results, for its instructor: a row per option,
 * its text rendered as inline Markdown, with its count and percentage as text
 * beside a bar named by that text and then the count. An option may be only
 * maths, whose MathML not every accessibility checker reads, so the count
 * keeps the bar's name from ever being empty. Correct options say so in text
 * ("Correct") beside an icon, never by colour alone. A percentage is of the
 * responses, so with several choices allowed they may pass 100% together.
 * The projector passes showCorrect false before the answer is revealed, and
 * then nothing marks an option correct (ADR-017).
 */
import type {McqQuestion, McqResults} from "../schemas.js";
import {computed} from "vue";
import {useHostKit} from "../hostKit.js";

const props = withDefaults(defineProps<{
  question: McqQuestion
  results: McqResults
  idPrefix: string
  /** Whether the correct options say so; absent, they do. */
  showCorrect?: boolean
  /** The projector's limit on groups, which fixed options ignore; declared so it never lands on the list as an attribute. */
  groupLimit?: number
}>(), {showCorrect: true, groupLimit: undefined});

const {RichText} = useHostKit().components;

const rows = computed(() => {
  const counts = new Map(props.results.options.map((option) => [option.optionId, option.count]));
  const total = props.results.responseCount;
  return props.question.content.options.map((option) => {
    const count = counts.get(option.id) ?? 0;
    return { ...option, count, percent: total > 0 ? Math.round((count / total) * 100) : 0 };
  });
});
</script>

<template>
  <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
  <ul class="list-unstyled d-flex flex-column ga-4" role="list">
    <li v-for="(option, index) in rows" :key="option.id">
      <!-- The hidden commas keep the parts apart when read out: Vue drops the spaces between tags. -->
      <div class="d-flex flex-wrap align-center gc-2 mb-1">
        <RichText :id="`${idPrefix}-option-${index}`" :source="option.text" inline class="text-body-1 text-break"></RichText>
        <v-chip v-if="showCorrect && option.correct" size="small" variant="outlined" label class="font-weight-bold">
          <span class="d-sr-only">, </span><v-icon icon="mdi-check-circle" start aria-hidden="true"></v-icon>Correct
        </v-chip>
        <span :id="`${idPrefix}-option-${index}-count`" class="text-body-1 font-weight-bold ms-auto"><span class="d-sr-only">, </span>{{ option.count }} ({{ option.percent }}%)</span>
      </div>
      <v-progress-linear
        :model-value="option.percent"
        :aria-labelledby="`${idPrefix}-option-${index} ${idPrefix}-option-${index}-count`"
        color="primary"
        height="12"
        rounded
      ></v-progress-linear>
    </li>
  </ul>
</template>
