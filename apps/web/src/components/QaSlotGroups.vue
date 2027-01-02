<script setup lang="ts">
/**
 * The audience questions asked in Q&A slots that have no panel of their own
 * on the page (F18), under "Asked during Q&A slots": one group for each slot,
 * in the order its first question was asked, named by the slot's prompt when
 * the page knows it and "A Q&A slot" otherwise, each listed as
 * `QaQuestionList` lists them. A slot can lack a panel because the page
 * cannot tell it is one (its type is unknown, disabled, failed to load, or its
 * content cannot be read), because it was deleted from the collection, or
 * because it is no longer the question whose results are shown; its
 * questions are listed here so that none is listed nowhere. Nothing is
 * shown when there are none.
 */
import QaQuestionList from "@/components/QaQuestionList.vue";
import RichText from "@/components/RichText.vue";
import type {QaQuestion} from "@engageed/shared";
import {computed} from "vue";

const props = withDefaults(defineProps<{
  /** The questions asked in slots with no panel on the page; any asked outside a slot are ignored. */
  questions: readonly QaQuestion[]
  /** The prompts the page knows, by question id. */
  prompts?: ReadonlyMap<string, string>
  /** Prefixes the ids in the lists, so two lists on one page never share one. */
  idPrefix: string
}>(), { prompts: () => new Map() });

const slots = computed(() => {
  const bySlot = new Map<string, QaQuestion[]>();
  for (const question of props.questions) {
    if (question.questionId === null) {
      continue;
    }
    const held = bySlot.get(question.questionId);
    if (held) {
      held.push(question);
    } else {
      bySlot.set(question.questionId, [question]);
    }
  }
  return [...bySlot].map(([questionId, questions]) => ({ questionId, questions, prompt: props.prompts.get(questionId) ?? null }));
});
</script>

<template>
  <div v-if="slots.length > 0" class="mt-6">
    <h3 class="text-h6 mb-2">Asked during Q&amp;A slots</h3>
    <!-- A div, not a section: a landmark for each slot would crowd the page's landmarks. -->
    <div v-for="slot in slots" :key="slot.questionId" class="mb-4">
      <h4 class="text-subtitle-1 font-weight-bold text-break mb-2">
        <RichText v-if="slot.prompt !== null" :source="slot.prompt" inline></RichText>
        <template v-else>A Q&amp;A slot</template>
      </h4>
      <QaQuestionList :questions="slot.questions" :id-prefix="`${idPrefix}-${slot.questionId}`"></QaQuestionList>
    </div>
  </div>
</template>
