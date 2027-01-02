<script setup lang="ts">
/**
 * Audience questions as the instructor sees them (F18): grouped with the
 * shared `groupQaQuestions`, so every page groups alike, most asked first,
 * each with how many students asked it when more than one did, and the
 * total. The live session page, a Q&A slot's results and the review share
 * it. With `announce` the total is a polite status, which is how new
 * questions are read out: a burst changes one count rather than reading
 * each question. The text is plain text, never `RichText` or maths.
 */
import type {QaQuestion} from "@engageed/shared";
import {groupQaQuestions} from "@engageed/shared/qa-groups";
import {computed} from "vue";

const props = defineProps<{
  questions: readonly QaQuestion[]
  /** Makes the total a live region: only where questions arrive while the page is open. */
  announce?: boolean
  /** Prefixes the ids in the list, so two lists on one page never share one. */
  idPrefix: string
}>();

const groups = computed(() => groupQaQuestions(props.questions));

const total = computed(() => {
  const count = props.questions.length;
  return `${count} ${count === 1 ? "question" : "questions"}`;
});
</script>

<template>
  <div>
    <p :id="`${idPrefix}-count`" :role="announce ? 'status' : undefined" class="text-h6 mb-3">{{ total }}</p>
    <p v-if="groups.length === 0" class="text-body-1">No questions yet.</p>
    <!-- role="list": Safari drops list semantics from a list with list-style: none. -->
    <ol v-else :id="`${idPrefix}-list`" class="list-unstyled d-flex flex-column ga-2" role="list">
      <li v-for="group in groups" :key="group.ids[0]">
        <v-sheet border rounded class="pa-3">
          <p class="text-body-1 text-break">{{ group.text }}</p>
          <p v-if="group.count > 1" class="text-body-2 mt-1">
            <v-icon icon="mdi-account-multiple" size="small" class="me-1" aria-hidden="true"></v-icon>Asked by {{ group.count }} students
          </p>
        </v-sheet>
      </li>
    </ol>
  </div>
</template>
